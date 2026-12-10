"""Deterministic idempotent tool execution backed by database UNIQUE(idempotency_key)."""

from __future__ import annotations

import hashlib
import time
import uuid
from dataclasses import dataclass
from typing import Any

from durable_agent.store import DurableStateStore, canonical_json

SUPPORTED_TOOLS: frozenset[str] = frozenset(
    {
        "reserve_inventory",
        "issue_refund",
        "send_customer_email",
        "update_ledger",
        "suspend_account",
    }
)


def compute_args_hash(args: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json(args).encode("utf-8")).hexdigest()


def compute_idempotency_key(
    run_id: str,
    step_index: int,
    tool_name: str,
    args: dict[str, Any],
) -> str:
    """Deterministic idempotency key: sha256(run_id + step_index + tool_name + canonical_args)."""
    payload = f"{run_id}|{step_index}|{tool_name}|{canonical_json(args)}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class ToolExecutionResult:
    tool_name: str
    idempotency_key: str | None
    external_ref: str
    receipt: dict[str, Any]
    idempotent_receipt_hit: bool
    latency_ms: float


def _normalize_tool_args(tool_name: str, args: dict[str, Any], defaults: dict[str, Any]) -> dict[str, Any]:
    """Ensure required canonical fields exist for deterministic hashing & validation."""
    merged = dict(args)
    if tool_name == "reserve_inventory":
        return {
            "order_id": str(merged.get("order_id") or defaults.get("order_id", "ORD-000")),
            "sku": str(merged.get("sku") or defaults.get("sku", "SKU-GEN-100")),
            "quantity": int(merged.get("quantity") or defaults.get("quantity", 1)),
            "warehouse": str(merged.get("warehouse") or defaults.get("warehouse", "WH-US-EAST")),
        }
    if tool_name == "issue_refund":
        return {
            "order_id": str(merged.get("order_id") or defaults.get("order_id", "ORD-000")),
            "customer_id": str(merged.get("customer_id") or defaults.get("customer_id", "CUST-000")),
            "amount_usd": round(float(merged.get("amount_usd", defaults.get("amount_usd", 0.0))), 2),
            "reason": str(merged.get("reason") or defaults.get("reason", "operational refund")),
        }
    if tool_name == "send_customer_email":
        return {
            "customer_id": str(merged.get("customer_id") or defaults.get("customer_id", "CUST-000")),
            "order_id": str(merged.get("order_id") or defaults.get("order_id", "ORD-000")),
            "template": str(merged.get("template") or "order_resolution"),
            "summary": str(merged.get("summary") or defaults.get("reason", "Action completed")),
        }
    if tool_name == "update_ledger":
        return {
            "account_id": str(merged.get("account_id") or defaults.get("account_id", "ACC-OPS-001")),
            "order_id": str(merged.get("order_id") or defaults.get("order_id", "ORD-000")),
            "entry_type": str(merged.get("entry_type") or "adjustment"),
            "amount_usd": round(float(merged.get("amount_usd", defaults.get("amount_usd", 0.0))), 2),
            "reference": str(merged.get("reference") or defaults.get("order_id", "ORD-000")),
        }
    if tool_name == "suspend_account":
        return {
            "customer_id": str(merged.get("customer_id") or defaults.get("customer_id", "CUST-000")),
            "order_id": str(merged.get("order_id") or defaults.get("order_id", "ORD-000")),
            "reason": str(merged.get("reason") or defaults.get("reason", "fraud escalation")),
        }
    raise ValueError(f"Unsupported tool: {tool_name}")


def _build_receipt(tool_name: str, args: dict[str, Any], external_ref: str) -> tuple[dict[str, Any], float]:
    amount = round(float(args.get("amount_usd", 0.0)), 2)
    if tool_name == "reserve_inventory":
        return (
            {
                "status": "RESERVED",
                "external_ref": external_ref,
                "order_id": args["order_id"],
                "sku": args["sku"],
                "quantity": args["quantity"],
                "warehouse": args["warehouse"],
            },
            0.0,
        )
    if tool_name == "issue_refund":
        return (
            {
                "status": "REFUNDED",
                "external_ref": external_ref,
                "order_id": args["order_id"],
                "customer_id": args["customer_id"],
                "amount_usd": amount,
                "reason": args["reason"],
            },
            amount,
        )
    if tool_name == "send_customer_email":
        return (
            {
                "status": "SENT",
                "external_ref": external_ref,
                "customer_id": args["customer_id"],
                "order_id": args["order_id"],
                "template": args["template"],
            },
            0.0,
        )
    if tool_name == "update_ledger":
        return (
            {
                "status": "POSTED",
                "external_ref": external_ref,
                "account_id": args["account_id"],
                "order_id": args["order_id"],
                "entry_type": args["entry_type"],
                "amount_usd": amount,
                "reference": args["reference"],
            },
            amount,
        )
    if tool_name == "suspend_account":
        return (
            {
                "status": "SUSPENDED",
                "external_ref": external_ref,
                "customer_id": args["customer_id"],
                "order_id": args["order_id"],
                "reason": args["reason"],
            },
            0.0,
        )
    raise ValueError(f"Unsupported tool: {tool_name}")


class IdempotentToolExecutor:
    """Executes side-effecting operational tools with deterministic database-enforced idempotency."""

    def __init__(self, store: DurableStateStore) -> None:
        self.store = store

    def execute(
        self,
        *,
        run_id: str,
        step_index: int,
        tool_name: str,
        args: dict[str, Any],
        defaults: dict[str, Any],
        worker_pid: int,
        expected_fencing_token: int | None = None,
    ) -> ToolExecutionResult:
        t0 = time.perf_counter()
        canonical_args = _normalize_tool_args(tool_name, args, defaults)
        idem_key = compute_idempotency_key(run_id, step_index, tool_name, canonical_args)
        args_hash = compute_args_hash(canonical_args)

        # Fast-path lookup: if an earlier (crashed) worker already executed this exact side effect
        # before committing `step_journal`, return the immutable cached receipt immediately.
        existing = self.store.get_idempotent_effect(idem_key)
        if existing is not None:
            self.store.append_event(
                run_id=run_id,
                event_type="IDEMPOTENT_RECEIPT_HIT",
                worker_pid=worker_pid,
                step_index=step_index,
                details={
                    "tool_name": tool_name,
                    "idempotency_key": idem_key,
                    "external_ref": existing.external_ref,
                    "original_pid": existing.executed_by_pid,
                    "prevented_duplicate": True,
                },
            )
            return ToolExecutionResult(
                tool_name=tool_name,
                idempotency_key=idem_key,
                external_ref=existing.external_ref,
                receipt=existing.receipt_data,
                idempotent_receipt_hit=True,
                latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            )

        # Deterministic external reference derived from idempotency_key prefix.
        prefix = {
            "reserve_inventory": "RES",
            "issue_refund": "REF",
            "send_customer_email": "EML",
            "update_ledger": "LDG",
            "suspend_account": "SUS",
        }[tool_name]
        external_ref = f"{prefix}-{idem_key[:12].upper()}"
        receipt, amount_usd = _build_receipt(tool_name, canonical_args, external_ref)

        # Atomic UNIQUE(idempotency_key) + INSERT ... ON CONFLICT DO NOTHING enforces
        # exactly-once external effect execution even under concurrent race conditions.
        effect, created = self.store.record_idempotent_effect(
            idempotency_key=idem_key,
            run_id=run_id,
            step_index=step_index,
            tool_name=tool_name,
            args_hash=args_hash,
            args_data=canonical_args,
            receipt_data=receipt,
            external_ref=external_ref,
            amount_usd=amount_usd,
            worker_pid=worker_pid,
            expected_fencing_token=expected_fencing_token,
        )
        return ToolExecutionResult(
            tool_name=tool_name,
            idempotency_key=idem_key,
            external_ref=effect.external_ref,
            receipt=effect.receipt_data,
            idempotent_receipt_hit=not created,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )


class UnprotectedToolExecutor:
    """Non-idempotent baseline tool executor (no idempotency keys, writes directly to external ledger)."""

    def __init__(self, store: DurableStateStore) -> None:
        self.store = store

    def execute(
        self,
        *,
        run_id: str,
        tool_name: str,
        args: dict[str, Any],
        defaults: dict[str, Any],
        worker_pid: int,
        expected_fencing_token: int | None = None,
    ) -> ToolExecutionResult:
        t0 = time.perf_counter()
        canonical_args = _normalize_tool_args(tool_name, args, defaults)
        external_ref = f"UNP-{uuid.uuid4().hex[:12].upper()}"
        receipt, amount_usd = _build_receipt(tool_name, canonical_args, external_ref)
        self.store.record_unprotected_external_effect(
            run_id=run_id,
            tool_name=tool_name,
            external_ref=external_ref,
            amount_usd=amount_usd,
            payload_data=receipt,
            worker_pid=worker_pid,
        )
        return ToolExecutionResult(
            tool_name=tool_name,
            idempotency_key=None,
            external_ref=external_ref,
            receipt=receipt,
            idempotent_receipt_hit=False,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
        )
