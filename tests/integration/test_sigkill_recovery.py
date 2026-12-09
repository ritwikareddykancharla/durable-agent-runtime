"""REAL OS-process SIGKILL (os.kill(pid, signal.SIGKILL)) mid-run crash recovery integration tests.

Runs 100% offline (no HF_TOKEN required) in CI using real child Python worker processes
spawned via `subprocess.Popen` and genuinely terminated with kernel `SIGKILL` (exit code `-9`).
"""

from __future__ import annotations

import signal
from pathlib import Path

from durable_agent.harness import run_baseline_with_sigkill, run_durable_with_sigkill
from durable_agent.models import WorkflowInput
from durable_agent.store import DurableStateStore


def _refund_workflow(wf_id: str, amount_usd: float, category: str = "crash") -> WorkflowInput:
    return WorkflowInput(
        workflow_id=wf_id,
        category=category,
        workflow_type="refund",
        order_id=f"ORD-{wf_id}",
        customer_id=f"CUST-{wf_id}",
        account_id="ACC-OPS-100",
        amount_usd=amount_usd,
        reason="Verified shipping damage",
        instructions="Issue refund, update ledger, and send customer email.",
        expected_tools=["issue_refund", "update_ledger", "send_customer_email"],
    )


def test_real_sigkill_after_step_0_plan_replays_plan_without_re_calling_llm(tmp_path: Path) -> None:
    store = DurableStateStore(f"sqlite:///{tmp_path / 'crash_plan.db'}")
    wf = _refund_workflow("SIG-PLAN-01", amount_usd=140.0)

    outcome = run_durable_with_sigkill(
        store=store,
        workflow=wf,
        llm_mode="offline",
        crash_points=["after_plan"],
    )

    assert outcome.status == "COMPLETED"
    assert len(outcome.crashes) == 1
    assert outcome.crashes[0].exit_code == -signal.SIGKILL
    assert outcome.crashes[0].crash_point == "after_plan"
    assert len(outcome.worker_pids) == 2
    assert outcome.worker_pids[0] != outcome.worker_pids[1]
    assert outcome.replayed_steps >= 1
    assert outcome.wasted_llm_steps == 0
    assert outcome.duplicate_effects == 0
    assert outcome.actual_external_effects == outcome.expected_effects == 3

    events = [e.event_type for e in store.list_events(outcome.run_id)]
    assert "SIGKILL_INJECTED" in events
    assert "LEASE_RECLAIMED" in events
    assert "STEP_REPLAYED" in events


def test_real_sigkill_after_tool_effect_before_journal_commit_zero_duplicates(tmp_path: Path) -> None:
    """Hardest crash window: OS kills worker AFTER external tool side effect & BEFORE journal commit."""
    store = DurableStateStore(f"sqlite:///{tmp_path / 'crash_tool.db'}")
    wf = _refund_workflow("SIG-TOOL-01", amount_usd=185.0)

    outcome = run_durable_with_sigkill(
        store=store,
        workflow=wf,
        llm_mode="offline",
        crash_points=["after_tool_before_journal"],
    )

    assert outcome.status == "COMPLETED"
    assert len(outcome.crashes) == 1
    assert outcome.crashes[0].exit_code == -signal.SIGKILL
    assert outcome.crashes[0].crash_point == "after_tool_before_journal"
    assert outcome.worker_pids[0] != outcome.worker_pids[1]
    # Restarted worker MUST hit the cached idempotent receipt instead of issuing a second refund!
    assert outcome.idempotent_receipt_hits >= 1
    assert outcome.duplicate_effects == 0
    assert outcome.actual_external_effects == outcome.expected_effects == 3

    # Verify step_journal reflects that step 1 recovered via idempotent receipt hit
    step1 = store.get_step(outcome.run_id, 1)
    assert step1 is not None
    assert step1.idempotent_receipt_hit is True
    assert step1.worker_pid == outcome.worker_pids[1]


def test_real_sigkill_during_approval_wait_and_after_approval_zero_duplicates(tmp_path: Path) -> None:
    """Double real SIGKILL: once while waiting in WAITING_APPROVAL, and again after approval & tool effect."""
    store = DurableStateStore(f"sqlite:///{tmp_path / 'crash_approval.db'}")
    wf = _refund_workflow("SIG-APR-01", amount_usd=640.0, category="approval")

    outcome = run_durable_with_sigkill(
        store=store,
        workflow=wf,
        llm_mode="offline",
        crash_points=["while_waiting_approval", "after_tool_before_journal"],
        approval_decision="APPROVED",
    )

    assert outcome.status == "COMPLETED"
    assert outcome.approval_required is True
    assert outcome.approval_decision == "APPROVED"
    assert len(outcome.crashes) == 2
    assert all(c.exit_code == -signal.SIGKILL for c in outcome.crashes)
    assert len(set(outcome.worker_pids)) == 3
    assert outcome.idempotent_receipt_hits >= 1
    assert outcome.duplicate_effects == 0
    assert outcome.actual_external_effects == outcome.expected_effects == 3


def test_baseline_vs_durable_under_identical_real_sigkill(tmp_path: Path) -> None:
    """Proves non-durable baseline creates real duplicate side effects & wasted LLM calls under SIGKILL."""
    store = DurableStateStore(f"sqlite:///{tmp_path / 'compare.db'}")
    wf = _refund_workflow("CMP-01", amount_usd=199.0)

    baseline = run_baseline_with_sigkill(
        store=store,
        workflow=wf,
        run_id="baseline-cmp-01",
        llm_mode="offline",
        crash_points=["after_tool_before_journal"],
    )
    durable = run_durable_with_sigkill(
        store=store,
        workflow=wf,
        run_id="durable-cmp-01",
        llm_mode="offline",
        crash_points=["after_tool_before_journal"],
    )

    # Both suffered an identical real OS SIGKILL (-9)
    assert baseline.crashes[0].exit_code == -signal.SIGKILL
    assert durable.crashes[0].exit_code == -signal.SIGKILL

    # Baseline duplicated the external refund & wasted an entire LLM_PLAN call!
    assert baseline.duplicate_effects == 1
    assert baseline.actual_external_effects == 4
    assert baseline.wasted_llm_steps == 1
    assert baseline.wasted_tokens > 0

    # Durable had 0 duplicate external effects & 0 wasted LLM steps!
    assert durable.duplicate_effects == 0
    assert durable.actual_external_effects == 3
    assert durable.wasted_llm_steps == 0
    assert durable.idempotent_receipt_hits == 1
