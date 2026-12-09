"""Domain models for the durable agent execution runtime."""

from __future__ import annotations

from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class RunStatus(StrEnum):
    PENDING = "PENDING"
    RUNNING = "RUNNING"
    WAITING_APPROVAL = "WAITING_APPROVAL"
    COMPLETED = "COMPLETED"
    REJECTED = "REJECTED"
    FAILED = "FAILED"


class StepType(StrEnum):
    LLM_PLAN = "LLM_PLAN"
    TOOL_CALL = "TOOL_CALL"
    APPROVAL_GATE = "APPROVAL_GATE"
    LLM_SUMMARY = "LLM_SUMMARY"


class StepStatus(StrEnum):
    STARTED = "STARTED"
    COMMITTED = "COMMITTED"
    REPLAYED = "REPLAYED"
    WAITING_APPROVAL = "WAITING_APPROVAL"
    REJECTED = "REJECTED"
    FAILED = "FAILED"


class ApprovalStatus(StrEnum):
    PENDING = "PENDING"
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"


class WorkflowInput(BaseModel):
    """Structured operational ticket processed by the durable agent."""

    model_config = ConfigDict(extra="allow")

    workflow_id: str = Field(..., min_length=1)
    category: str = Field(
        default="normal",
        description="Workflow cohort: normal | crash | approval",
    )
    workflow_type: str = Field(
        default="order_operations",
        description="refund | fulfillment | fraud_suspension | billing_adjustment",
    )
    order_id: str = Field(..., min_length=1)
    customer_id: str = Field(..., min_length=1)
    account_id: str = Field(default="ACC-OPS-001")
    sku: str = Field(default="SKU-GEN-100")
    quantity: int = Field(default=1, ge=1)
    warehouse: str = Field(default="WH-US-EAST")
    amount_usd: float = Field(default=0.0, ge=0.0)
    reason: str = Field(..., min_length=3)
    instructions: str = Field(..., min_length=5)
    expected_tools: list[str] = Field(default_factory=list)


class PlannedAction(BaseModel):
    """Single deterministic tool invocation planned by the LLM."""

    model_config = ConfigDict(extra="forbid")

    tool_name: str = Field(..., min_length=1)
    args: dict[str, Any] = Field(default_factory=dict)
    rationale: str = Field(default="")


class ExecutionPlan(BaseModel):
    """Structured output of Step 0 (LLM_PLAN)."""

    model_config = ConfigDict(extra="forbid")

    summary: str = Field(..., min_length=3)
    risk_level: str = Field(default="low")
    actions: list[PlannedAction] = Field(..., min_length=1, max_length=5)


class FinalSummary(BaseModel):
    """Structured output of the final LLM_SUMMARY step."""

    model_config = ConfigDict(extra="forbid")

    resolution: str = Field(..., min_length=3)
    customer_message: str = Field(..., min_length=3)
    effects_verified: int = Field(default=0, ge=0)
    approval_status: str = Field(default="not_required")


class RunRecord(BaseModel):
    run_id: str
    workflow_id: str
    workflow_type: str
    status: RunStatus
    input_data: dict[str, Any]
    output_data: dict[str, Any] | None = None
    current_step_index: int = 0
    lease_owner: str | None = None
    lease_expires_at: float | None = None
    attempt_count: int = 0
    llm_tokens_in: int = 0
    llm_tokens_out: int = 0
    llm_cost_usd: float = 0.0
    checkpoint_writes: int = 0
    total_checkpoint_ms: float = 0.0
    created_at: float
    updated_at: float
    completed_at: float | None = None
    error: str | None = None


class StepJournalEntry(BaseModel):
    id: int
    run_id: str
    step_index: int
    step_type: StepType
    step_name: str
    status: StepStatus
    input_data: dict[str, Any]
    output_data: dict[str, Any]
    idempotency_key: str | None = None
    worker_id: str
    worker_pid: int
    llm_tokens_in: int = 0
    llm_tokens_out: int = 0
    llm_cost_usd: float = 0.0
    latency_ms: float = 0.0
    checkpoint_ms: float = 0.0
    idempotent_receipt_hit: bool = False
    created_at: float


class IdempotentEffect(BaseModel):
    idempotency_key: str
    run_id: str
    step_index: int
    tool_name: str
    args_hash: str
    args_data: dict[str, Any]
    receipt_data: dict[str, Any]
    external_ref: str
    executed_by_pid: int
    created_at: float


class ApprovalRequest(BaseModel):
    approval_id: str
    run_id: str
    step_index: int
    action_name: str
    risk_reason: str
    amount_usd: float
    payload_data: dict[str, Any]
    status: ApprovalStatus
    decided_by: str | None = None
    decision_note: str | None = None
    created_at: float
    decided_at: float | None = None


class WorkerLease(BaseModel):
    run_id: str
    worker_id: str
    worker_pid: int
    acquired_at: float
    heartbeat_at: float
    expires_at: float
    fencing_token: int


class ExternalEffectRecord(BaseModel):
    effect_id: int
    run_id: str
    idempotency_key: str | None = None
    tool_name: str
    external_ref: str
    amount_usd: float = 0.0
    payload_data: dict[str, Any]
    worker_pid: int
    created_at: float


class RunEvent(BaseModel):
    event_id: int
    run_id: str
    event_type: str
    worker_pid: int | None = None
    step_index: int | None = None
    details: dict[str, Any] = Field(default_factory=dict)
    created_at: float


class CreateRunRequest(BaseModel):
    workflow: WorkflowInput
    run_id: str | None = None


class ApprovalDecisionRequest(BaseModel):
    decided_by: str = Field(default="ops-reviewer", min_length=1)
    note: str = Field(default="Reviewed and verified via control plane.")
