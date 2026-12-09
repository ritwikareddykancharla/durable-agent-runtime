"""LLM reasoning clients: real HF Inference Router client and offline deterministic stub."""

from __future__ import annotations

import json
import os
import re
import time
from dataclasses import dataclass
from typing import Any, Protocol

import httpx

from durable_agent.models import ExecutionPlan, FinalSummary, PlannedAction, WorkflowInput
from durable_agent.tools import SUPPORTED_TOOLS

DEFAULT_HF_BASE_URL = "https://router.huggingface.co/v1/chat/completions"
DEFAULT_HF_MODEL = "Qwen/Qwen2.5-72B-Instruct"

PLAN_SYSTEM_PROMPT = """You are an operational workflow planner inside a durable execution engine.
Return ONLY a valid JSON object matching this exact schema (no markdown commentary outside JSON):
{
  "summary": "short 1-sentence plan description",
  "risk_level": "low | medium | high",
  "actions": [
    {
      "tool_name": "reserve_inventory | issue_refund | send_customer_email | update_ledger | suspend_account",
      "args": { ... },
      "rationale": "short reason"
    }
  ]
}

Tool argument contracts:
- reserve_inventory: {"order_id": str, "sku": str, "quantity": int, "warehouse": str}
- issue_refund: {"order_id": str, "customer_id": str, "amount_usd": float, "reason": str}
- send_customer_email: {"customer_id": str, "order_id": str, "template": str, "summary": str}
- update_ledger: {"account_id": str, "order_id": str, "entry_type": str, "amount_usd": float, "reference": str}
- suspend_account: {"customer_id": str, "order_id": str, "reason": str}

Rules:
1. Follow the workflow instructions precisely and use the exact order_id, customer_id, account_id, sku, quantity, warehouse, and amount_usd given in the ticket.
2. Include all required operational actions in logical order (2 to 3 actions).
3. Always put high-risk actions (issue_refund or suspend_account) before follow-up ledger/email steps when refunds or suspensions are requested.
"""

SUMMARY_SYSTEM_PROMPT = """You are an operational audit summarizer inside a durable execution engine.
Return ONLY a valid JSON object matching this exact schema:
{
  "resolution": "concise 1-sentence operational audit resolution",
  "customer_message": "concise 1-sentence message to the customer",
  "effects_verified": <integer count of committed tool receipts>,
  "approval_status": "not_required | approved | rejected"
}
"""


@dataclass(frozen=True)
class LLMCallResult:
    parsed: Any
    raw_text: str
    tokens_in: int
    tokens_out: int
    cost_usd: float
    latency_ms: float
    model: str


class AgentLLM(Protocol):
    def plan_workflow(self, workflow: WorkflowInput) -> LLMCallResult: ...

    def summarize_run(
        self,
        workflow: WorkflowInput,
        receipts: list[dict[str, Any]],
        approval_status: str,
    ) -> LLMCallResult: ...


def extract_json_object(text: str) -> dict[str, Any]:
    """Extract the first valid JSON object from an LLM response (handling optional code fences)."""
    cleaned = text.strip()
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", cleaned, flags=re.DOTALL)
    if fence:
        cleaned = fence.group(1).strip()
    else:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end != -1 and end > start:
            cleaned = cleaned[start : end + 1]
    obj = json.loads(cleaned)
    if not isinstance(obj, dict):
        raise TypeError("Expected top-level JSON object from LLM")
    return obj


class HFRouterClient:
    """Direct httpx client for Hugging Face Inference Router OpenAI-compatible chat completions."""

    def __init__(
        self,
        *,
        model: str | None = None,
        api_key: str | None = None,
        base_url: str = DEFAULT_HF_BASE_URL,
        timeout_s: float = 60.0,
        max_retries: int = 4,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        self.model = model or os.environ.get("HF_MODEL") or DEFAULT_HF_MODEL
        self.api_key = api_key if api_key is not None else os.environ.get("HF_TOKEN", "")
        if not self.api_key:
            raise RuntimeError("HF_TOKEN environment variable is required for HFRouterClient")
        self.base_url = base_url
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self._transport = transport

    def _chat(self, system_prompt: str, user_prompt: str, max_tokens: int = 512) -> tuple[str, int, int, float, float]:
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": 0.0,
            "max_tokens": max_tokens,
        }
        t0 = time.perf_counter()
        last_err: Exception | None = None
        for attempt in range(self.max_retries):
            try:
                with httpx.Client(timeout=self.timeout_s, transport=self._transport) as client:
                    resp = client.post(self.base_url, headers=headers, json=payload)
                if resp.status_code in (429, 500, 502, 503, 504):
                    raise httpx.HTTPStatusError(
                        f"Retryable status {resp.status_code}: {resp.text[:200]}",
                        request=resp.request,
                        response=resp,
                    )
                resp.raise_for_status()
                body = resp.json()
                text = body["choices"][0]["message"]["content"]
                usage = body.get("usage") or {}
                tokens_in = int(usage.get("prompt_tokens") or 0)
                tokens_out = int(usage.get("completion_tokens") or 0)
                cost = float(usage.get("cost") or 0.0)
                latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                return text, tokens_in, tokens_out, cost, latency_ms
            except (httpx.TimeoutException, httpx.TransportError, httpx.HTTPStatusError) as exc:
                last_err = exc
                if attempt + 1 >= self.max_retries:
                    break
                time.sleep(min(0.4 * (2**attempt), 4.0))
        raise RuntimeError(f"HF Router call failed after {self.max_retries} attempts: {last_err}")

    def plan_workflow(self, workflow: WorkflowInput) -> LLMCallResult:
        user_prompt = (
            f"Ticket JSON:\n{json.dumps(workflow.model_dump(), indent=2)}\n\n"
            "Produce the ExecutionPlan JSON now."
        )
        raw, tok_in, tok_out, cost, latency_ms = self._chat(
            PLAN_SYSTEM_PROMPT, user_prompt, max_tokens=512
        )
        data = extract_json_object(raw)
        # Filter/validate tool names strictly against SUPPORTED_TOOLS
        valid_actions: list[PlannedAction] = []
        for item in data.get("actions", []):
            tool_name = str(item.get("tool_name", "")).strip()
            if tool_name in SUPPORTED_TOOLS:
                valid_actions.append(
                    PlannedAction(
                        tool_name=tool_name,
                        args=dict(item.get("args") or {}),
                        rationale=str(item.get("rationale") or ""),
                    )
                )
        if not valid_actions:
            raise ValueError(f"LLM returned no supported tool actions: {raw[:200]}")
        plan = ExecutionPlan(
            summary=str(data.get("summary") or f"Execute workflow {workflow.workflow_id}"),
            risk_level=str(data.get("risk_level") or "medium"),
            actions=valid_actions,
        )
        return LLMCallResult(
            parsed=plan,
            raw_text=raw,
            tokens_in=tok_in,
            tokens_out=tok_out,
            cost_usd=cost,
            latency_ms=latency_ms,
            model=self.model,
        )

    def summarize_run(
        self,
        workflow: WorkflowInput,
        receipts: list[dict[str, Any]],
        approval_status: str,
    ) -> LLMCallResult:
        user_prompt = (
            f"Workflow ID: {workflow.workflow_id}\n"
            f"Order ID: {workflow.order_id}\n"
            f"Customer ID: {workflow.customer_id}\n"
            f"Approval status: {approval_status}\n"
            f"Committed tool receipts:\n{json.dumps(receipts, indent=2)}\n\n"
            "Produce the FinalSummary JSON now."
        )
        raw, tok_in, tok_out, cost, latency_ms = self._chat(
            SUMMARY_SYSTEM_PROMPT, user_prompt, max_tokens=256
        )
        data = extract_json_object(raw)
        summary = FinalSummary(
            resolution=str(data.get("resolution") or f"Completed workflow {workflow.workflow_id}"),
            customer_message=str(
                data.get("customer_message") or f"Your request for order {workflow.order_id} is complete."
            ),
            effects_verified=int(data.get("effects_verified", len(receipts))),
            approval_status=str(data.get("approval_status") or approval_status),
        )
        return LLMCallResult(
            parsed=summary,
            raw_text=raw,
            tokens_in=tok_in,
            tokens_out=tok_out,
            cost_usd=cost,
            latency_ms=latency_ms,
            model=self.model,
        )


class OfflineDeterministicLLM:
    """Zero-network deterministic LLM for offline pytest, CI, and local replay demos."""

    def __init__(self, model: str = "offline-deterministic-v1") -> None:
        self.model = model
        self.plan_calls = 0
        self.summary_calls = 0

    def plan_workflow(self, workflow: WorkflowInput) -> LLMCallResult:
        t0 = time.perf_counter()
        self.plan_calls += 1
        actions: list[PlannedAction] = []
        wtype = workflow.workflow_type

        if wtype == "fulfillment":
            actions = [
                PlannedAction(
                    tool_name="reserve_inventory",
                    args={
                        "order_id": workflow.order_id,
                        "sku": workflow.sku,
                        "quantity": workflow.quantity,
                        "warehouse": workflow.warehouse,
                    },
                    rationale="Reserve stock before ledger booking",
                ),
                PlannedAction(
                    tool_name="update_ledger",
                    args={
                        "account_id": workflow.account_id,
                        "order_id": workflow.order_id,
                        "entry_type": "fulfillment_hold",
                        "amount_usd": workflow.amount_usd,
                        "reference": workflow.order_id,
                    },
                    rationale="Record fulfillment hold in ledger",
                ),
                PlannedAction(
                    tool_name="send_customer_email",
                    args={
                        "customer_id": workflow.customer_id,
                        "order_id": workflow.order_id,
                        "template": "fulfillment_confirmed",
                        "summary": f"Reserved {workflow.quantity}x {workflow.sku} from {workflow.warehouse}",
                    },
                    rationale="Notify customer of confirmed reservation",
                ),
            ]
        elif wtype == "fraud_suspension":
            actions = [
                PlannedAction(
                    tool_name="suspend_account",
                    args={
                        "customer_id": workflow.customer_id,
                        "order_id": workflow.order_id,
                        "reason": workflow.reason,
                    },
                    rationale="Suspend account flagged for fraud pending human approval",
                ),
                PlannedAction(
                    tool_name="send_customer_email",
                    args={
                        "customer_id": workflow.customer_id,
                        "order_id": workflow.order_id,
                        "template": "account_security_notice",
                        "summary": f"Account review notice regarding {workflow.order_id}",
                    },
                    rationale="Deliver mandatory compliance notice",
                ),
            ]
        else:
            # refund / billing_adjustment
            actions = [
                PlannedAction(
                    tool_name="issue_refund",
                    args={
                        "order_id": workflow.order_id,
                        "customer_id": workflow.customer_id,
                        "amount_usd": workflow.amount_usd,
                        "reason": workflow.reason,
                    },
                    rationale="Issue customer refund for validated claim",
                ),
                PlannedAction(
                    tool_name="update_ledger",
                    args={
                        "account_id": workflow.account_id,
                        "order_id": workflow.order_id,
                        "entry_type": "refund_debit",
                        "amount_usd": workflow.amount_usd,
                        "reference": workflow.order_id,
                    },
                    rationale="Post refund accounting entry",
                ),
                PlannedAction(
                    tool_name="send_customer_email",
                    args={
                        "customer_id": workflow.customer_id,
                        "order_id": workflow.order_id,
                        "template": "refund_receipt",
                        "summary": f"Refund of ${workflow.amount_usd:.2f} processed for {workflow.order_id}",
                    },
                    rationale="Send refund confirmation to customer",
                ),
            ]

        risk = "high" if (workflow.amount_usd > 250.0 or wtype == "fraud_suspension") else "low"
        plan = ExecutionPlan(
            summary=f"Deterministic {wtype} plan for {workflow.order_id}",
            risk_level=risk,
            actions=actions,
        )
        raw = plan.model_dump_json()
        return LLMCallResult(
            parsed=plan,
            raw_text=raw,
            tokens_in=280,
            tokens_out=145,
            cost_usd=0.0,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            model=self.model,
        )

    def summarize_run(
        self,
        workflow: WorkflowInput,
        receipts: list[dict[str, Any]],
        approval_status: str,
    ) -> LLMCallResult:
        t0 = time.perf_counter()
        self.summary_calls += 1
        summary = FinalSummary(
            resolution=f"Completed {workflow.workflow_id} ({workflow.order_id}) with {len(receipts)} verified effects.",
            customer_message=f"Update for {workflow.order_id}: your operational request has been resolved.",
            effects_verified=len(receipts),
            approval_status=approval_status,
        )
        return LLMCallResult(
            parsed=summary,
            raw_text=summary.model_dump_json(),
            tokens_in=210,
            tokens_out=75,
            cost_usd=0.0,
            latency_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            model=self.model,
        )


def build_llm(mode: str = "offline", model: str | None = None) -> AgentLLM:
    if mode == "hf":
        return HFRouterClient(model=model)
    return OfflineDeterministicLLM()
