"""Human-in-the-loop approval policy and control-plane transitions."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from durable_agent.models import ApprovalRequest, ApprovalStatus
from durable_agent.store import DurableStateStore

REFUND_APPROVAL_THRESHOLD_USD = 250.0
LEDGER_APPROVAL_THRESHOLD_USD = 1000.0


@dataclass(frozen=True)
class ApprovalRequirement:
    required: bool
    risk_reason: str = ""
    amount_usd: float = 0.0


def evaluate_approval_policy(
    tool_name: str,
    args: dict[str, Any],
    defaults: dict[str, Any] | None = None,
) -> ApprovalRequirement:
    """Determine whether a planned side-effecting tool requires human approval."""
    fallback = defaults or {}
    amount = round(float(args.get("amount_usd", fallback.get("amount_usd", 0.0))), 2)

    if tool_name == "issue_refund" and amount > REFUND_APPROVAL_THRESHOLD_USD:
        return ApprovalRequirement(
            required=True,
            risk_reason=f"HIGH_VALUE_REFUND (${amount:.2f} > ${REFUND_APPROVAL_THRESHOLD_USD:.2f})",
            amount_usd=amount,
        )
    if tool_name == "suspend_account":
        return ApprovalRequirement(
            required=True,
            risk_reason="ACCOUNT_SUSPENSION (irreversible customer access lock)",
            amount_usd=amount,
        )
    if tool_name == "update_ledger" and amount > LEDGER_APPROVAL_THRESHOLD_USD:
        return ApprovalRequirement(
            required=True,
            risk_reason=f"HIGH_VALUE_LEDGER_ADJUSTMENT (${amount:.2f} > ${LEDGER_APPROVAL_THRESHOLD_USD:.2f})",
            amount_usd=amount,
        )
    return ApprovalRequirement(required=False, amount_usd=amount)


def approve_run(
    store: DurableStateStore,
    run_id: str,
    *,
    decided_by: str = "ops-reviewer",
    note: str = "Approved via control plane",
) -> ApprovalRequest:
    return store.decide_approval(
        run_id=run_id,
        decision=ApprovalStatus.APPROVED,
        decided_by=decided_by,
        note=note,
    )


def reject_run(
    store: DurableStateStore,
    run_id: str,
    *,
    decided_by: str = "ops-reviewer",
    note: str = "Rejected via control plane",
) -> ApprovalRequest:
    return store.decide_approval(
        run_id=run_id,
        decision=ApprovalStatus.REJECTED,
        decided_by=decided_by,
        note=note,
    )
