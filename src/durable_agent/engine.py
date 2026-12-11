"""Durable Execution Engine and Non-Durable In-Memory Baseline."""

from __future__ import annotations

import os
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from durable_agent.approvals import evaluate_approval_policy
from durable_agent.llm import AgentLLM
from durable_agent.models import (
    ApprovalStatus,
    ExecutionPlan,
    FinalSummary,
    RunRecord,
    RunStatus,
    StepStatus,
    StepType,
    WorkflowInput,
)
from durable_agent.store import DurableStateStore, StaleLeaseError
from durable_agent.tools import IdempotentToolExecutor, UnprotectedToolExecutor

CrashHook = Callable[[str, dict[str, Any]], None]


class DurableAgentEngine:
    """Journaled, idempotent, human-approval-aware agent runtime."""

    def __init__(self, store: DurableStateStore, llm: AgentLLM) -> None:
        self.store = store
        self.llm = llm
        self.tools = IdempotentToolExecutor(store)

    def execute_run(
        self,
        run_id: str,
        *,
        worker_id: str | None = None,
        worker_pid: int | None = None,
        crash_hook: CrashHook | None = None,
        lease_ttl_s: float = 30.0,
    ) -> RunRecord:
        pid = worker_pid if worker_pid is not None else os.getpid()
        wid = worker_id or f"worker-{pid}"

        run = self.store.get_run(run_id)
        if run is None:
            raise LookupError(f"Run not found: {run_id}")
        if run.status in (RunStatus.COMPLETED, RunStatus.REJECTED, RunStatus.FAILED):
            return run
        if run.status == RunStatus.WAITING_APPROVAL:
            return run

        lease = self.store.acquire_lease_for_run(
            run_id, worker_id=wid, worker_pid=pid, lease_ttl_s=lease_ttl_s
        )
        if lease is None:
            current = self.store.get_run(run_id)
            assert current is not None
            return current

        workflow = WorkflowInput.model_validate(run.input_data)
        defaults = workflow.model_dump()
        journal = {entry.step_index: entry for entry in self.store.get_step_journal(run_id)}

        try:
            # --- STEP 0: LLM_PLAN ---
            if 0 in journal and journal[0].status == StepStatus.COMMITTED:
                plan = ExecutionPlan.model_validate(journal[0].output_data)
                self.store.append_event(
                    run_id=run_id,
                    event_type="STEP_REPLAYED",
                    worker_pid=pid,
                    step_index=0,
                    details={
                        "step_type": StepType.LLM_PLAN.value,
                        "step_name": "plan_workflow",
                        "saved_llm_tokens": journal[0].llm_tokens_in + journal[0].llm_tokens_out,
                        "saved_cost_usd": journal[0].llm_cost_usd,
                        "original_pid": journal[0].worker_pid,
                    },
                )
            else:
                llm_res = self.llm.plan_workflow(workflow)
                plan = llm_res.parsed
                entry, _ = self.store.commit_step(
                    run_id=run_id,
                    step_index=0,
                    step_type=StepType.LLM_PLAN,
                    step_name="plan_workflow",
                    status=StepStatus.COMMITTED,
                    input_data={"workflow_id": workflow.workflow_id, "order_id": workflow.order_id},
                    output_data=plan.model_dump(),
                    worker_id=wid,
                    worker_pid=pid,
                    llm_tokens_in=llm_res.tokens_in,
                    llm_tokens_out=llm_res.tokens_out,
                    llm_cost_usd=llm_res.cost_usd,
                    latency_ms=llm_res.latency_ms,
                    expected_fencing_token=lease.fencing_token,
                )
                # Always adopt the canonical committed plan in case a concurrent worker won the step-0 race.
                plan = ExecutionPlan.model_validate(entry.output_data)
                journal[0] = entry
                if crash_hook is not None:
                    crash_hook("after_plan", {"run_id": run_id, "step_index": 0, "pid": pid})

            # --- STEPS 1..N: PLANNED TOOL STEPS (WITH APPROVAL GATES + IDEMPOTENCY) ---
            receipts: list[dict[str, Any]] = []
            approval_status_str = "not_required"
            tool_crash_armed = True

            for idx, action in enumerate(plan.actions, start=1):
                if idx in journal and journal[idx].status == StepStatus.COMMITTED:
                    receipts.append(journal[idx].output_data)
                    self.store.append_event(
                        run_id=run_id,
                        event_type="STEP_REPLAYED",
                        worker_pid=pid,
                        step_index=idx,
                        details={
                            "step_type": StepType.TOOL_CALL.value,
                            "step_name": action.tool_name,
                            "idempotency_key": journal[idx].idempotency_key,
                            "original_pid": journal[idx].worker_pid,
                        },
                    )
                    continue

                if idx in journal and journal[idx].status == StepStatus.REJECTED:
                    return self.store.complete_run(
                        run_id=run_id,
                        status=RunStatus.REJECTED,
                        output_data={"rejected_step": idx, "tool_name": action.tool_name},
                        worker_id=wid,
                        worker_pid=pid,
                        expected_fencing_token=lease.fencing_token,
                    )

                # Check human approval policy before executing side effect
                policy = evaluate_approval_policy(action.tool_name, action.args, defaults)
                if policy.required:
                    existing_apr = self.store.get_approval_for_step(run_id, idx)
                    if existing_apr is None or existing_apr.status == ApprovalStatus.PENDING:
                        apr = self.store.create_or_get_approval_request(
                            run_id=run_id,
                            step_index=idx,
                            action_name=action.tool_name,
                            risk_reason=policy.risk_reason,
                            amount_usd=policy.amount_usd,
                            payload_data=action.args,
                            worker_id=wid,
                            worker_pid=pid,
                            expected_fencing_token=lease.fencing_token,
                        )
                        if crash_hook is not None:
                            crash_hook(
                                "while_waiting_approval",
                                {
                                    "run_id": run_id,
                                    "step_index": idx,
                                    "approval_id": apr.approval_id,
                                    "pid": pid,
                                },
                            )
                        paused = self.store.get_run(run_id)
                        assert paused is not None
                        return paused

                    if existing_apr.status == ApprovalStatus.REJECTED:
                        approval_status_str = "rejected"
                        self.store.commit_step(
                            run_id=run_id,
                            step_index=idx,
                            step_type=StepType.APPROVAL_GATE,
                            step_name=action.tool_name,
                            status=StepStatus.REJECTED,
                            input_data=action.args,
                            output_data={
                                "approval_id": existing_apr.approval_id,
                                "decision": "REJECTED",
                                "decided_by": existing_apr.decided_by,
                                "note": existing_apr.decision_note,
                            },
                            worker_id=wid,
                            worker_pid=pid,
                            expected_fencing_token=lease.fencing_token,
                        )
                        return self.store.complete_run(
                            run_id=run_id,
                            status=RunStatus.REJECTED,
                            output_data={
                                "resolution": f"Halted at step {idx} ({action.tool_name}): human reviewer rejected action.",
                                "approval_id": existing_apr.approval_id,
                                "decided_by": existing_apr.decided_by,
                                "approval_status": "rejected",
                                "effects_verified": len(receipts),
                            },
                            worker_id=wid,
                            worker_pid=pid,
                            expected_fencing_token=lease.fencing_token,
                        )

                    if existing_apr.status == ApprovalStatus.APPROVED:
                        approval_status_str = "approved"

                # Renew lease heartbeat before side-effecting step
                if not self.store.renew_lease(run_id, wid, lease.fencing_token, lease_ttl_s=lease_ttl_s):
                    raise StaleLeaseError(f"Lease lost before tool step {idx} for run {run_id}")

                # Execute tool with deterministic idempotency key
                tool_res = self.tools.execute(
                    run_id=run_id,
                    step_index=idx,
                    tool_name=action.tool_name,
                    args=action.args,
                    defaults=defaults,
                    worker_pid=pid,
                    expected_fencing_token=lease.fencing_token,
                )

                # Critical distributed-systems crash window:
                # Worker executed external side effect & recorded idempotent receipt,
                # BEFORE committing `step_journal`!
                if crash_hook is not None and tool_crash_armed and not tool_res.idempotent_receipt_hit:
                    tool_crash_armed = False
                    crash_hook(
                        "after_tool_before_journal",
                        {
                            "run_id": run_id,
                            "step_index": idx,
                            "tool_name": action.tool_name,
                            "idempotency_key": tool_res.idempotency_key,
                            "external_ref": tool_res.external_ref,
                            "pid": pid,
                        },
                    )

                entry, _ = self.store.commit_step(
                    run_id=run_id,
                    step_index=idx,
                    step_type=StepType.TOOL_CALL,
                    step_name=action.tool_name,
                    status=StepStatus.COMMITTED,
                    input_data=action.args,
                    output_data=tool_res.receipt,
                    worker_id=wid,
                    worker_pid=pid,
                    idempotency_key=tool_res.idempotency_key,
                    latency_ms=tool_res.latency_ms,
                    idempotent_receipt_hit=tool_res.idempotent_receipt_hit,
                    expected_fencing_token=lease.fencing_token,
                )
                journal[idx] = entry
                receipts.append(tool_res.receipt)

            # --- FINAL STEP: LLM_SUMMARY ---
            final_idx = len(plan.actions) + 1
            if final_idx in journal and journal[final_idx].status == StepStatus.COMMITTED:
                summary = FinalSummary.model_validate(journal[final_idx].output_data)
                self.store.append_event(
                    run_id=run_id,
                    event_type="STEP_REPLAYED",
                    worker_pid=pid,
                    step_index=final_idx,
                    details={
                        "step_type": StepType.LLM_SUMMARY.value,
                        "step_name": "summarize_run",
                        "original_pid": journal[final_idx].worker_pid,
                    },
                )
            else:
                sum_res = self.llm.summarize_run(workflow, receipts, approval_status_str)
                summary = sum_res.parsed
                entry, _ = self.store.commit_step(
                    run_id=run_id,
                    step_index=final_idx,
                    step_type=StepType.LLM_SUMMARY,
                    step_name="summarize_run",
                    status=StepStatus.COMMITTED,
                    input_data={"receipt_count": len(receipts), "approval_status": approval_status_str},
                    output_data=summary.model_dump(),
                    worker_id=wid,
                    worker_pid=pid,
                    llm_tokens_in=sum_res.tokens_in,
                    llm_tokens_out=sum_res.tokens_out,
                    llm_cost_usd=sum_res.cost_usd,
                    latency_ms=sum_res.latency_ms,
                    expected_fencing_token=lease.fencing_token,
                )
                journal[final_idx] = entry

            return self.store.complete_run(
                run_id=run_id,
                status=RunStatus.COMPLETED,
                output_data={
                    "plan_summary": plan.summary,
                    "summary": summary.model_dump(),
                    "receipts": receipts,
                },
                worker_id=wid,
                worker_pid=pid,
                expected_fencing_token=lease.fencing_token,
            )
        except StaleLeaseError:
            current = self.store.get_run(run_id)
            assert current is not None
            return current
        except Exception as exc:
            try:
                self.store.complete_run(
                    run_id=run_id,
                    status=RunStatus.FAILED,
                    output_data=None,
                    worker_id=wid,
                    worker_pid=pid,
                    error=str(exc),
                    expected_fencing_token=lease.fencing_token,
                )
            except StaleLeaseError:
                pass
            raise


@dataclass
class BaselineAttemptMetrics:
    run_id: str
    worker_pid: int
    completed: bool
    status: str
    llm_calls: int = 0
    llm_tokens_in: int = 0
    llm_tokens_out: int = 0
    llm_cost_usd: float = 0.0
    tool_calls_executed: int = 0
    receipts: list[dict[str, Any]] = field(default_factory=list)
    latency_ms: float = 0.0


class InMemoryBaselineEngine:
    """Non-durable in-memory agent runner (no step journal, no idempotency keys, no durable approvals).

    Used as the control baseline: when SIGKILL strikes mid-run, all in-memory state is lost
    and any retry starts over from Step 0, re-invoking the LLM and duplicating external side effects.
    """

    def __init__(self, store: DurableStateStore, llm: AgentLLM) -> None:
        self.store = store
        self.llm = llm
        self.tools = UnprotectedToolExecutor(store)

    def execute_once(
        self,
        *,
        run_id: str,
        workflow: WorkflowInput,
        approval_decision: str = "APPROVED",
        crash_hook: CrashHook | None = None,
        telemetry_file: str | None = None,
    ) -> BaselineAttemptMetrics:
        """Run one non-durable attempt in memory. Persists only telemetry sidecar + external effects."""
        import json

        pid = os.getpid()
        t0 = time.perf_counter()
        defaults = workflow.model_dump()
        metrics = BaselineAttemptMetrics(
            run_id=run_id,
            worker_pid=pid,
            completed=False,
            status="RUNNING",
        )

        def _flush_telemetry() -> None:
            if telemetry_file:
                with open(telemetry_file, "w", encoding="utf-8") as fh:
                    json.dump(
                        {
                            "run_id": metrics.run_id,
                            "worker_pid": metrics.worker_pid,
                            "completed": metrics.completed,
                            "status": metrics.status,
                            "llm_calls": metrics.llm_calls,
                            "llm_tokens_in": metrics.llm_tokens_in,
                            "llm_tokens_out": metrics.llm_tokens_out,
                            "llm_cost_usd": metrics.llm_cost_usd,
                            "tool_calls_executed": metrics.tool_calls_executed,
                            "latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
                        },
                        fh,
                    )

        # Step 0: LLM Plan (in-memory only!)
        plan_res = self.llm.plan_workflow(workflow)
        plan: ExecutionPlan = plan_res.parsed
        metrics.llm_calls += 1
        metrics.llm_tokens_in += plan_res.tokens_in
        metrics.llm_tokens_out += plan_res.tokens_out
        metrics.llm_cost_usd += plan_res.cost_usd
        _flush_telemetry()

        if crash_hook is not None:
            crash_hook("after_plan", {"run_id": run_id, "step_index": 0, "pid": pid})

        approval_status = "not_required"
        tool_crash_armed = True

        for idx, action in enumerate(plan.actions, start=1):
            policy = evaluate_approval_policy(action.tool_name, action.args, defaults)
            if policy.required:
                # Non-durable runner holds approval wait in process memory!
                # If SIGKILL arrives here, the in-memory approval pause & plan are completely lost.
                metrics.status = "WAITING_APPROVAL_IN_MEMORY"
                _flush_telemetry()
                if crash_hook is not None:
                    crash_hook("while_waiting_approval", {"run_id": run_id, "step_index": idx, "pid": pid})
                if approval_decision == "REJECTED":
                    metrics.completed = True
                    metrics.status = "REJECTED"
                    metrics.latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
                    _flush_telemetry()
                    return metrics
                approval_status = "approved"

            # Execute unprotected side-effecting tool (no idempotency key!)
            tool_res = self.tools.execute(
                run_id=run_id,
                tool_name=action.tool_name,
                args=action.args,
                defaults=defaults,
                worker_pid=pid,
            )
            metrics.tool_calls_executed += 1
            metrics.receipts.append(tool_res.receipt)
            _flush_telemetry()

            if crash_hook is not None and tool_crash_armed:
                tool_crash_armed = False
                crash_hook(
                    "after_tool_before_journal",
                    {
                        "run_id": run_id,
                        "step_index": idx,
                        "tool_name": action.tool_name,
                        "external_ref": tool_res.external_ref,
                        "pid": pid,
                    },
                )

        # Final LLM summary
        sum_res = self.llm.summarize_run(workflow, metrics.receipts, approval_status)
        metrics.llm_calls += 1
        metrics.llm_tokens_in += sum_res.tokens_in
        metrics.llm_tokens_out += sum_res.tokens_out
        metrics.llm_cost_usd += sum_res.cost_usd
        metrics.completed = True
        metrics.status = "COMPLETED"
        metrics.latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        _flush_telemetry()
        return metrics
