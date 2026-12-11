"""Unit tests for DurableStateStore (SQLite WAL + PostgreSQL SQL adapter parity)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from durable_agent.models import ApprovalStatus, RunStatus, StepStatus, StepType, WorkflowInput
from durable_agent.store import (
    DurableStateStore,
    StaleLeaseError,
    is_postgres_dsn,
    translate_ddl_for_postgres,
    translate_sql_for_postgres,
)


def _sample_workflow(wf_id: str = "WF-01", amount: float = 120.0) -> WorkflowInput:
    return WorkflowInput(
        workflow_id=wf_id,
        category="normal",
        workflow_type="refund",
        order_id="ORD-1001",
        customer_id="CUST-101",
        amount_usd=amount,
        reason="Damaged item in transit",
        instructions="Issue refund, update ledger, and notify customer.",
    )


def test_postgres_dialect_translation() -> None:
    assert is_postgres_dsn("postgresql://user:pass@localhost:5432/durable")
    assert is_postgres_dsn("postgres://user:pass@db:5432/durable")
    assert not is_postgres_dsn("sqlite:///local.db")

    ddl = "CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, x TEXT)"
    assert translate_ddl_for_postgres(ddl) == "CREATE TABLE t (id BIGSERIAL PRIMARY KEY, x TEXT)"

    sql = "SELECT * FROM runs WHERE run_id = ? AND status = ? AND note = 'what?'"
    assert (
        translate_sql_for_postgres(sql)
        == "SELECT * FROM runs WHERE run_id = %s AND status = %s AND note = 'what?'"
    )


def test_sqlite_wal_create_commit_and_replay(tmp_path: Path) -> None:
    db_path = tmp_path / "durable.db"
    store = DurableStateStore(f"sqlite:///{db_path}")
    assert store.backend == "sqlite"

    run = store.create_run(_sample_workflow())
    assert run.status == RunStatus.PENDING
    assert run.current_step_index == 0

    lease = store.acquire_lease_for_run(run.run_id, worker_id="w-1", worker_pid=os.getpid())
    assert lease is not None
    assert lease.fencing_token == 1

    entry, ckpt_ms = store.commit_step(
        run_id=run.run_id,
        step_index=0,
        step_type=StepType.LLM_PLAN,
        step_name="plan_workflow",
        status=StepStatus.COMMITTED,
        input_data={"order_id": "ORD-1001"},
        output_data={"summary": "Refund plan", "actions": []},
        worker_id="w-1",
        worker_pid=os.getpid(),
        llm_tokens_in=250,
        llm_tokens_out=110,
        llm_cost_usd=0.00012,
        latency_ms=420.0,
    )
    assert entry.step_index == 0
    assert ckpt_ms >= 0.0

    # Duplicate step_index insert is ignored via UNIQUE(run_id, step_index)
    dup_entry, _ = store.commit_step(
        run_id=run.run_id,
        step_index=0,
        step_type=StepType.LLM_PLAN,
        step_name="plan_workflow",
        status=StepStatus.COMMITTED,
        input_data={"order_id": "DIFFERENT"},
        output_data={"summary": "Overwrite attempt"},
        worker_id="w-2",
        worker_pid=os.getpid(),
    )
    assert dup_entry.output_data["summary"] == "Refund plan"

    refreshed = store.get_run(run.run_id)
    assert refreshed is not None
    assert refreshed.current_step_index == 1
    assert refreshed.llm_tokens_in == 250
    assert refreshed.checkpoint_writes == 1


def test_idempotent_effect_unique_constraint_prevents_duplicates(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'idem.db'}")
    run = store.create_run(_sample_workflow())

    eff1, created1 = store.record_idempotent_effect(
        idempotency_key="sha256-fixed-key-001",
        run_id=run.run_id,
        step_index=1,
        tool_name="issue_refund",
        args_hash="abc",
        args_data={"order_id": "ORD-1001", "amount_usd": 120.0},
        receipt_data={"status": "REFUNDED", "external_ref": "REF-1"},
        external_ref="REF-1",
        amount_usd=120.0,
        worker_pid=10001,
    )
    assert created1 is True
    assert eff1.external_ref == "REF-1"

    # Second attempt from a restarted worker with same key hits ON CONFLICT DO NOTHING
    eff2, created2 = store.record_idempotent_effect(
        idempotency_key="sha256-fixed-key-001",
        run_id=run.run_id,
        step_index=1,
        tool_name="issue_refund",
        args_hash="abc",
        args_data={"order_id": "ORD-1001", "amount_usd": 120.0},
        receipt_data={"status": "REFUNDED", "external_ref": "REF-2-SHOULD-NOT-WIN"},
        external_ref="REF-2-SHOULD-NOT-WIN",
        amount_usd=120.0,
        worker_pid=20002,
    )
    assert created2 is False
    assert eff2.external_ref == "REF-1"
    assert eff2.executed_by_pid == 10001

    # Physical external ledger has EXACTLY 1 row (0 duplicates!)
    ext = store.list_external_effects(run.run_id)
    assert len(ext) == 1
    assert ext[0].external_ref == "REF-1"


def test_dead_pid_lease_reclamation_and_fencing(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'lease.db'}")
    run = store.create_run(_sample_workflow())

    # Simulate a lease held by a dead OS PID (999999 does not exist)
    lease1 = store.acquire_lease_for_run(run.run_id, worker_id="dead-worker", worker_pid=999999, lease_ttl_s=600.0)
    assert lease1 is not None
    assert lease1.fencing_token == 1

    # Brand new live worker reclaims immediately because previous PID is dead
    lease2 = store.acquire_lease_for_run(
        run.run_id, worker_id="live-worker", worker_pid=os.getpid(), lease_ttl_s=60.0
    )
    assert lease2 is not None
    assert lease2.fencing_token == 2
    assert lease2.worker_pid == os.getpid()

    events = [e.event_type for e in store.list_events(run.run_id)]
    assert "LEASE_RECLAIMED" in events

    # Stale fencing token (1) is rejected on renew_lease, commit_step, record_idempotent_effect, and complete_run
    assert store.renew_lease(run.run_id, "dead-worker", expected_fencing_token=1) is False
    assert store.renew_lease(run.run_id, "live-worker", expected_fencing_token=2) is True

    with pytest.raises(StaleLeaseError):
        store.commit_step(
            run_id=run.run_id,
            step_index=0,
            step_type=StepType.LLM_PLAN,
            step_name="plan_workflow",
            status=StepStatus.COMMITTED,
            input_data={},
            output_data={"summary": "zombie"},
            worker_id="dead-worker",
            worker_pid=999999,
            expected_fencing_token=1,
        )

    with pytest.raises(StaleLeaseError):
        store.record_idempotent_effect(
            idempotency_key="zombie-key",
            run_id=run.run_id,
            step_index=1,
            tool_name="issue_refund",
            args_hash="z",
            args_data={},
            receipt_data={},
            external_ref="REF-Z",
            amount_usd=10.0,
            worker_pid=999999,
            expected_fencing_token=1,
        )

    with pytest.raises(StaleLeaseError):
        store.complete_run(
            run_id=run.run_id,
            status=RunStatus.FAILED,
            output_data=None,
            worker_id="dead-worker",
            worker_pid=999999,
            error="zombie failure",
            expected_fencing_token=1,
        )


def test_approval_lifecycle_transitions(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'apr.db'}")
    run = store.create_run(_sample_workflow(amount=500.0))
    store.acquire_lease_for_run(run.run_id, worker_id="w-1", worker_pid=os.getpid())

    apr = store.create_or_get_approval_request(
        run_id=run.run_id,
        step_index=1,
        action_name="issue_refund",
        risk_reason="HIGH_VALUE_REFUND",
        amount_usd=500.0,
        payload_data={"amount_usd": 500.0},
        worker_id="w-1",
        worker_pid=os.getpid(),
    )
    assert apr.status == ApprovalStatus.PENDING
    paused = store.get_run(run.run_id)
    assert paused is not None and paused.status == RunStatus.WAITING_APPROVAL
    assert store.get_lease(run.run_id) is None

    decided = store.decide_approval(
        run_id=run.run_id,
        decision=ApprovalStatus.APPROVED,
        decided_by="alice",
        note="Verified receipt",
    )
    assert decided.status == ApprovalStatus.APPROVED
    resumed = store.get_run(run.run_id)
    assert resumed is not None and resumed.status == RunStatus.PENDING

    with pytest.raises(LookupError):
        store.decide_approval(
            run_id=run.run_id,
            decision=ApprovalStatus.APPROVED,
            decided_by="bob",
            note="Duplicate approve",
        )


def test_fencing_token_stays_monotonic_across_approval_pause(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'mono.db'}")
    run = store.create_run(_sample_workflow(amount=775.0))

    lease1 = store.acquire_lease_for_run(run.run_id, worker_id="w-1", worker_pid=os.getpid())
    assert lease1 is not None and lease1.fencing_token == 1

    # Pause for approval deletes the lease row
    store.create_or_get_approval_request(
        run_id=run.run_id,
        step_index=1,
        action_name="issue_refund",
        risk_reason="HIGH_VALUE_REFUND",
        amount_usd=775.0,
        payload_data={"amount_usd": 775.0},
        worker_id="w-1",
        worker_pid=os.getpid(),
        expected_fencing_token=lease1.fencing_token,
    )
    assert store.get_lease(run.run_id) is None

    store.decide_approval(
        run_id=run.run_id,
        decision=ApprovalStatus.APPROVED,
        decided_by="ops-reviewer",
        note="Approved",
    )

    # Next worker must receive fencing_token == 2 (never reset to 1)
    lease2 = store.acquire_lease_for_run(run.run_id, worker_id="w-2", worker_pid=os.getpid())
    assert lease2 is not None and lease2.fencing_token == 2

    # A stalled pre-pause worker holding token 1 is now fenced out on both commit_step and create_or_get_approval_request
    with pytest.raises(StaleLeaseError):
        store.commit_step(
            run_id=run.run_id,
            step_index=1,
            step_type=StepType.TOOL_CALL,
            step_name="issue_refund",
            status=StepStatus.COMMITTED,
            input_data={},
            output_data={"status": "STALE"},
            worker_id="w-1",
            worker_pid=os.getpid(),
            expected_fencing_token=lease1.fencing_token,
        )

    with pytest.raises(StaleLeaseError):
        store.create_or_get_approval_request(
            run_id=run.run_id,
            step_index=2,
            action_name="suspend_account",
            risk_reason="STALE_PAUSE",
            amount_usd=0.0,
            payload_data={},
            worker_id="w-1",
            worker_pid=os.getpid(),
            expected_fencing_token=lease1.fencing_token,
        )
