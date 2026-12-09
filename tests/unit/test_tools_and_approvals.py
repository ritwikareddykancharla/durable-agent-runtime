"""Unit tests for deterministic idempotency keys, tool execution, and approval policies."""

from __future__ import annotations

from pathlib import Path

from durable_agent.approvals import evaluate_approval_policy
from durable_agent.models import WorkflowInput
from durable_agent.store import DurableStateStore
from durable_agent.tools import IdempotentToolExecutor, compute_idempotency_key


def test_idempotency_key_is_deterministic_and_arg_order_invariant() -> None:
    k1 = compute_idempotency_key(
        "run-1",
        1,
        "issue_refund",
        {"order_id": "ORD-1", "amount_usd": 199.99, "customer_id": "C-1"},
    )
    k2 = compute_idempotency_key(
        "run-1",
        1,
        "issue_refund",
        {"customer_id": "C-1", "amount_usd": 199.99, "order_id": "ORD-1"},
    )
    k3 = compute_idempotency_key(
        "run-1",
        2,
        "issue_refund",
        {"customer_id": "C-1", "amount_usd": 199.99, "order_id": "ORD-1"},
    )
    assert k1 == k2
    assert len(k1) == 64
    assert k1 != k3


def test_idempotent_tool_executor_caches_receipt_across_worker_pids(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'tools.db'}")
    wf = WorkflowInput(
        workflow_id="WF-T1",
        order_id="ORD-55",
        customer_id="CUST-55",
        amount_usd=95.0,
        reason="Late shipment",
        instructions="Issue refund",
    )
    run = store.create_run(wf)
    executor = IdempotentToolExecutor(store)

    r1 = executor.execute(
        run_id=run.run_id,
        step_index=1,
        tool_name="issue_refund",
        args={"order_id": "ORD-55", "customer_id": "CUST-55", "amount_usd": 95.0, "reason": "Late shipment"},
        defaults=wf.model_dump(),
        worker_pid=11111,
    )
    assert r1.idempotent_receipt_hit is False

    # Simulated restarted worker executes same step again before journal commit
    r2 = executor.execute(
        run_id=run.run_id,
        step_index=1,
        tool_name="issue_refund",
        args={"reason": "Late shipment", "amount_usd": 95.0, "customer_id": "CUST-55", "order_id": "ORD-55"},
        defaults=wf.model_dump(),
        worker_pid=22222,
    )
    assert r2.idempotent_receipt_hit is True
    assert r2.external_ref == r1.external_ref
    assert r2.idempotency_key == r1.idempotency_key
    assert len(store.list_external_effects(run.run_id)) == 1


def test_approval_policy_thresholds() -> None:
    low_refund = evaluate_approval_policy("issue_refund", {"amount_usd": 250.0})
    assert low_refund.required is False

    high_refund = evaluate_approval_policy("issue_refund", {"amount_usd": 250.01})
    assert high_refund.required is True
    assert "HIGH_VALUE_REFUND" in high_refund.risk_reason

    suspension = evaluate_approval_policy("suspend_account", {"customer_id": "C-9"})
    assert suspension.required is True
    assert "ACCOUNT_SUSPENSION" in suspension.risk_reason

    high_ledger = evaluate_approval_policy("update_ledger", {"amount_usd": 1200.0})
    assert high_ledger.required is True
    assert "HIGH_VALUE_LEDGER_ADJUSTMENT" in high_ledger.risk_reason

    email = evaluate_approval_policy("send_customer_email", {"customer_id": "C-9"})
    assert email.required is False
