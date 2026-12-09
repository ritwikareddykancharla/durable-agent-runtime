"""FastAPI control plane and Durable Run & Crash-Recovery Timeline Inspector API."""

from __future__ import annotations

import json
import os
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from durable_agent.approvals import approve_run, reject_run
from durable_agent.engine import DurableAgentEngine
from durable_agent.harness import run_durable_with_sigkill
from durable_agent.llm import build_llm
from durable_agent.models import ApprovalDecisionRequest, CreateRunRequest, WorkflowInput
from durable_agent.store import DurableStateStore

REPO_ROOT = Path(__file__).resolve().parents[2]
UI_DIR = REPO_ROOT / "ui"
DOC_DIR = REPO_ROOT / "doc"
BENCH_RESULTS_PATH = REPO_ROOT / "bench" / "results" / "results.json"
BENCH_TRACES_PATH = REPO_ROOT / "bench" / "results" / "live_crash_traces.jsonl"


def create_app(
    dsn: str | None = None,
    llm_mode: str | None = None,
    auto_execute_on_create: bool = False,
) -> FastAPI:
    app = FastAPI(
        title="Durable Agent Runtime",
        version="0.1.0",
        description="Postgres/SQLite WAL-backed durable execution engine with idempotent tools, human approvals, and SIGKILL recovery.",
    )
    store = DurableStateStore(dsn or os.environ.get("DATABASE_URL") or "sqlite:///durable_agent.db")
    resolved_llm_mode = llm_mode or os.environ.get("DURABLE_LLM_MODE", "offline")

    app.state.store = store
    app.state.llm_mode = resolved_llm_mode
    app.state.auto_execute = auto_execute_on_create

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "backend": store.backend,
            "llm_mode": resolved_llm_mode,
        }

    @app.post("/runs")
    def create_run(
        req: CreateRunRequest,
        execute: bool = Query(default=auto_execute_on_create),
    ) -> dict[str, Any]:
        run = store.create_run(req.workflow, run_id=req.run_id)
        if execute:
            llm = build_llm(mode=resolved_llm_mode)
            engine = DurableAgentEngine(store, llm)
            run = engine.execute_run(run.run_id)
        return _serialize_run_detail(store, run.run_id)

    @app.get("/runs")
    def list_runs(limit: int = Query(default=100, ge=1, le=500)) -> dict[str, Any]:
        runs = store.list_runs(limit=limit)
        return {
            "count": len(runs),
            "runs": [r.model_dump() for r in runs],
        }

    @app.get("/runs/{run_id}")
    def get_run(run_id: str) -> dict[str, Any]:
        run = store.get_run(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
        return _serialize_run_detail(store, run_id)

    @app.post("/runs/{run_id}/approve")
    def approve(
        run_id: str,
        body: ApprovalDecisionRequest | None = None,
        resume: bool = Query(default=True),
    ) -> dict[str, Any]:
        run = store.get_run(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
        decision = body or ApprovalDecisionRequest()
        try:
            approval = approve_run(
                store, run_id, decided_by=decision.decided_by, note=decision.note
            )
        except LookupError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if resume:
            llm = build_llm(mode=resolved_llm_mode)
            engine = DurableAgentEngine(store, llm)
            engine.execute_run(run_id)
        detail = _serialize_run_detail(store, run_id)
        detail["approval"] = approval.model_dump()
        return detail

    @app.post("/runs/{run_id}/reject")
    def reject(
        run_id: str,
        body: ApprovalDecisionRequest | None = None,
        resume: bool = Query(default=True),
    ) -> dict[str, Any]:
        run = store.get_run(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
        decision = body or ApprovalDecisionRequest(note="Rejected via control plane.")
        try:
            approval = reject_run(
                store, run_id, decided_by=decision.decided_by, note=decision.note
            )
        except LookupError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if resume:
            llm = build_llm(mode=resolved_llm_mode)
            engine = DurableAgentEngine(store, llm)
            engine.execute_run(run_id)
        detail = _serialize_run_detail(store, run_id)
        detail["approval"] = approval.model_dump()
        return detail

    @app.post("/demo/sigkill-replay")
    def run_live_sigkill_demo(
        crash_point: str = Query(
            default="after_tool_before_journal",
            pattern="^(after_plan|after_tool_before_journal|while_waiting_approval)$",
        ),
    ) -> dict[str, Any]:
        """Trigger a real offline OS SIGKILL subprocess crash-and-recover demo on demand."""
        is_approval = crash_point == "while_waiting_approval"
        wf = WorkflowInput(
            workflow_id=f"DEMO-{uuid.uuid4().hex[:6].upper()}",
            category="approval" if is_approval else "crash",
            workflow_type="refund",
            order_id=f"ORD-DEMO-{uuid.uuid4().hex[:4].upper()}",
            customer_id="CUST-DEMO-42",
            account_id="ACC-DEMO-01",
            amount_usd=480.0 if is_approval else 125.0,
            reason="Live browser-triggered SIGKILL crash-recovery verification",
            instructions=(
                "Issue customer refund, post ledger debit, and send confirmation email."
            ),
            expected_tools=["issue_refund", "update_ledger", "send_customer_email"],
        )
        outcome = run_durable_with_sigkill(
            store=store,
            workflow=wf,
            llm_mode="offline",
            crash_points=[crash_point],
            approval_decision="APPROVED",
        )
        detail = _serialize_run_detail(store, outcome.run_id)
        detail["demo_outcome"] = {
            "worker_pids": outcome.worker_pids,
            "crashes": [
                {
                    "crash_point": c.crash_point,
                    "killed_pid": c.killed_pid,
                    "exit_code": c.exit_code,
                    "killed_at": c.killed_at,
                }
                for c in outcome.crashes
            ],
            "duplicate_effects": outcome.duplicate_effects,
            "replayed_steps": outcome.replayed_steps,
            "idempotent_receipt_hits": outcome.idempotent_receipt_hits,
        }
        return detail

    @app.get("/api/benchmark")
    def get_benchmark_results() -> dict[str, Any]:
        if not BENCH_RESULTS_PATH.exists():
            return {"available": False, "message": "Benchmark results not generated yet."}
        return json.loads(BENCH_RESULTS_PATH.read_text(encoding="utf-8"))

    @app.get("/api/traces")
    def get_benchmark_traces() -> dict[str, Any]:
        if not BENCH_TRACES_PATH.exists():
            return {"count": 0, "traces": []}
        traces: list[dict[str, Any]] = []
        with BENCH_TRACES_PATH.open("r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if line:
                    traces.append(json.loads(line))
        return {"count": len(traces), "traces": traces}

    @app.get("/doc/architecture.svg")
    def get_architecture_svg() -> FileResponse:
        svg_path = DOC_DIR / "architecture.svg"
        if not svg_path.exists():
            raise HTTPException(status_code=404, detail="architecture.svg not found")
        return FileResponse(svg_path, media_type="image/svg+xml")

    if UI_DIR.exists():
        app.mount("/", StaticFiles(directory=str(UI_DIR), html=True), name="ui")

    return app


def _serialize_run_detail(store: DurableStateStore, run_id: str) -> dict[str, Any]:
    run = store.get_run(run_id)
    assert run is not None
    journal = store.get_step_journal(run_id)
    effects = store.list_idempotent_effects(run_id)
    approvals = store.list_approvals(run_id)
    external_ledger = store.list_external_effects(run_id)
    events = store.list_events(run_id)
    lease = store.get_lease(run_id)
    return {
        "run": run.model_dump(),
        "lease": lease.model_dump() if lease else None,
        "step_journal": [s.model_dump() for s in journal],
        "idempotent_effects": [e.model_dump() for e in effects],
        "approval_requests": [a.model_dump() for a in approvals],
        "external_effect_ledger": [x.model_dump() for x in external_ledger],
        "events": [ev.model_dump() for ev in events],
    }


app = create_app()


def run_server() -> None:
    import uvicorn

    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run("durable_agent.api:app", host="0.0.0.0", port=port, reload=False)
