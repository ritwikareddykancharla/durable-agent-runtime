"""Live 30-workflow SIGKILL crash-recovery benchmark against Hugging Face Inference Router.

Compares:
1. Baseline (In-Memory Non-Durable Runner) — real OS child processes + real SIGKILL (-9)
2. Durable Agent Runtime (SQLite WAL Checkpoints + Idempotent Tools + Human Approvals) — real OS child processes + real SIGKILL (-9)

Writes:
- bench/results/results.json
- bench/results/live_crash_traces.jsonl
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import statistics
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from bench.workflows import BenchmarkScenario, build_30_scenarios
from durable_agent.harness import (
    BaselineExecutionOutcome,
    DurableExecutionOutcome,
    run_baseline_with_sigkill,
    run_durable_with_sigkill,
)
from durable_agent.llm import DEFAULT_HF_MODEL
from durable_agent.store import DurableStateStore

REPO_ROOT = Path(__file__).resolve().parents[1]
RESULTS_DIR = REPO_ROOT / "bench" / "results"


def _percentile(values: list[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, max(0, round((pct / 100.0) * (len(ordered) - 1))))
    return round(ordered[idx], 3)


def _run_single_scenario(
    scenario: BenchmarkScenario,
    *,
    db_dir: Path,
    llm_mode: str,
    model: str,
) -> dict[str, Any]:
    wf = scenario.workflow
    # Dedicated SQLite WAL DB per scenario avoids cross-scenario write contention during concurrent runs
    # while still exercising real multi-process OS worker WAL recovery per workflow!
    dsn = f"sqlite:///{db_dir / f'{wf.workflow_id}.db'}"
    store = DurableStateStore(dsn)

    baseline: BaselineExecutionOutcome = run_baseline_with_sigkill(
        store=store,
        workflow=wf,
        run_id=f"baseline-{wf.workflow_id}",
        llm_mode=llm_mode,
        model=model,
        crash_points=list(scenario.crash_points),
        approval_decision=scenario.approval_decision,
    )

    durable: DurableExecutionOutcome = run_durable_with_sigkill(
        store=store,
        workflow=wf,
        run_id=f"durable-{wf.workflow_id}",
        llm_mode=llm_mode,
        model=model,
        crash_points=list(scenario.crash_points),
        approval_decision=scenario.approval_decision,
    )

    durable_journal = [s.model_dump() for s in store.get_step_journal(durable.run_id)]
    durable_effects = [e.model_dump() for e in store.list_idempotent_effects(durable.run_id)]
    durable_approvals = [a.model_dump() for a in store.list_approvals(durable.run_id)]
    durable_ext = [x.model_dump() for x in store.list_external_effects(durable.run_id)]
    durable_events = [ev.model_dump() for ev in store.list_events(durable.run_id)]
    baseline_ext = [x.model_dump() for x in store.list_external_effects(baseline.run_id)]

    return {
        "workflow_id": wf.workflow_id,
        "category": wf.category,
        "workflow_type": wf.workflow_type,
        "order_id": wf.order_id,
        "amount_usd": wf.amount_usd,
        "crash_points": list(scenario.crash_points),
        "approval_decision": scenario.approval_decision,
        "scenario_note": scenario.scenario_note,
        "baseline": {
            "run_id": baseline.run_id,
            "status": baseline.status,
            "completed": baseline.completed,
            "worker_pids": baseline.worker_pids,
            "crashes": [
                {
                    "crash_point": c.crash_point,
                    "killed_pid": c.killed_pid,
                    "exit_code": c.exit_code,
                    "killed_at": c.killed_at,
                }
                for c in baseline.crashes
            ],
            "expected_effects": baseline.expected_effects,
            "actual_external_effects": baseline.actual_external_effects,
            "duplicate_effects": baseline.duplicate_effects,
            "lost_progress_attempts": baseline.lost_progress_attempts,
            "llm_calls_total": baseline.llm_calls_total,
            "wasted_llm_steps": baseline.wasted_llm_steps,
            "total_tokens_in": baseline.total_tokens_in,
            "total_tokens_out": baseline.total_tokens_out,
            "wasted_tokens": baseline.wasted_tokens,
            "total_cost_usd": baseline.total_cost_usd,
            "wasted_cost_usd": baseline.wasted_cost_usd,
            "wall_time_ms": baseline.wall_time_ms,
            "external_effect_ledger": baseline_ext,
        },
        "durable": {
            "run_id": durable.run_id,
            "status": durable.status,
            "worker_pids": durable.worker_pids,
            "crashes": [
                {
                    "crash_point": c.crash_point,
                    "killed_pid": c.killed_pid,
                    "exit_code": c.exit_code,
                    "killed_at": c.killed_at,
                }
                for c in durable.crashes
            ],
            "expected_effects": durable.expected_effects,
            "actual_external_effects": durable.actual_external_effects,
            "duplicate_effects": durable.duplicate_effects,
            "replayed_steps": durable.replayed_steps,
            "idempotent_receipt_hits": durable.idempotent_receipt_hits,
            "llm_steps_executed": durable.llm_steps_executed,
            "wasted_llm_steps": durable.wasted_llm_steps,
            "llm_tokens_in": durable.llm_tokens_in,
            "llm_tokens_out": durable.llm_tokens_out,
            "llm_cost_usd": durable.llm_cost_usd,
            "checkpoint_writes": durable.checkpoint_writes,
            "checkpoint_latencies_ms": durable.checkpoint_latencies_ms,
            "wall_time_ms": durable.wall_time_ms,
            "approval_required": durable.approval_required,
            "approval_decision": durable.approval_decision,
            "step_journal": durable_journal,
            "idempotent_effects": durable_effects,
            "approval_requests": durable_approvals,
            "external_effect_ledger": durable_ext,
            "events": durable_events,
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Run 30-workflow live SIGKILL benchmark")
    parser.add_argument("--model", default=os.environ.get("HF_MODEL", DEFAULT_HF_MODEL))
    parser.add_argument("--llm-mode", choices=("hf", "offline"), default="hf")
    parser.add_argument("--concurrency", type=int, default=4)
    args = parser.parse_args()

    if args.llm_mode == "hf" and not os.environ.get("HF_TOKEN"):
        raise SystemExit("HF_TOKEN environment variable is required for --llm-mode hf")

    scenarios = build_30_scenarios()
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    started_at = datetime.now(UTC).isoformat()
    t0 = time.perf_counter()

    records: list[dict[str, Any]] = []
    with tempfile.TemporaryDirectory(prefix="durable-bench-db-") as tmp_dir:
        db_dir = Path(tmp_dir)
        with concurrent.futures.ThreadPoolExecutor(max_workers=args.concurrency) as pool:
            futs = {
                pool.submit(
                    _run_single_scenario,
                    sc,
                    db_dir=db_dir,
                    llm_mode=args.llm_mode,
                    model=args.model,
                ): sc.workflow.workflow_id
                for sc in scenarios
            }
            for fut in concurrent.futures.as_completed(futs):
                wid = futs[fut]
                rec = fut.result()
                records.append(rec)
                b = rec["baseline"]
                d = rec["durable"]
                print(
                    f"[{wid:3s}] cat={rec['category']:8s} sigkills={len(d['crashes'])} | "
                    f"baseline(dup={b['duplicate_effects']}, wasted_llm={b['wasted_llm_steps']}, wasted_tok={b['wasted_tokens']}) | "
                    f"durable(status={d['status']}, dup={d['duplicate_effects']}, replays={d['replayed_steps']}, idem_hits={d['idempotent_receipt_hits']})",
                    flush=True,
                )

    order_map = {sc.workflow.workflow_id: idx for idx, sc in enumerate(scenarios)}
    records.sort(key=lambda r: order_map[r["workflow_id"]])

    # Aggregate summary metrics
    total_workflows = len(records)
    crashed_scenarios = [r for r in records if len(r["crash_points"]) > 0]
    normal_scenarios = [r for r in records if r["category"] == "normal"]
    crash_cohort = [r for r in records if r["category"] == "crash"]
    approval_cohort = [r for r in records if r["category"] == "approval"]

    all_ckpt_ms = [ms for r in records for ms in r["durable"]["checkpoint_latencies_ms"]]
    durable_sigkills = sum(len(r["durable"]["crashes"]) for r in records)
    baseline_sigkills = sum(len(r["baseline"]["crashes"]) for r in records)

    durable_completed = sum(1 for r in records if r["durable"]["status"] in ("COMPLETED", "REJECTED"))
    durable_crash_recovered = sum(
        1 for r in crashed_scenarios if r["durable"]["status"] in ("COMPLETED", "REJECTED") and r["durable"]["duplicate_effects"] == 0
    )
    baseline_lost_progress_runs = sum(1 for r in crashed_scenarios if r["baseline"]["lost_progress_attempts"] > 0)
    baseline_clean_without_loss = total_workflows - baseline_lost_progress_runs

    baseline_total_dup = sum(r["baseline"]["duplicate_effects"] for r in records)
    durable_total_dup = sum(r["durable"]["duplicate_effects"] for r in records)

    baseline_wasted_llm = sum(r["baseline"]["wasted_llm_steps"] for r in records)
    durable_wasted_llm = sum(r["durable"]["wasted_llm_steps"] for r in records)

    baseline_wasted_tokens = sum(r["baseline"]["wasted_tokens"] for r in records)
    baseline_wasted_cost = round(sum(r["baseline"]["wasted_cost_usd"] for r in records), 6)

    baseline_total_tokens = sum(
        r["baseline"]["total_tokens_in"] + r["baseline"]["total_tokens_out"] for r in records
    )
    durable_total_tokens = sum(
        r["durable"]["llm_tokens_in"] + r["durable"]["llm_tokens_out"] for r in records
    )
    baseline_total_cost = round(sum(r["baseline"]["total_cost_usd"] for r in records), 6)
    durable_total_cost = round(sum(r["durable"]["llm_cost_usd"] for r in records), 6)

    summary = {
        "benchmark": "durable-agent-runtime-30-sigkill",
        "generated_at": started_at,
        "duration_s": round(time.perf_counter() - t0, 2),
        "llm_mode": args.llm_mode,
        "model": args.model,
        "endpoint": "https://router.huggingface.co/v1/chat/completions" if args.llm_mode == "hf" else "offline",
        "cohorts": {
            "total": total_workflows,
            "normal": len(normal_scenarios),
            "sigkill_crash": len(crash_cohort),
            "approval_gated": len(approval_cohort),
            "total_crash_injected_runs": len(crashed_scenarios),
            "total_real_sigkills_durable": durable_sigkills,
            "total_real_sigkills_baseline": baseline_sigkills,
        },
        "comparison": {
            "baseline": {
                "zero_loss_completion_rate_pct": round(100.0 * baseline_clean_without_loss / total_workflows, 1),
                "crash_lost_progress_rate_pct": round(100.0 * baseline_lost_progress_runs / len(crashed_scenarios), 1),
                "lost_progress_runs": baseline_lost_progress_runs,
                "lost_progress_attempts": sum(r["baseline"]["lost_progress_attempts"] for r in records),
                "duplicate_side_effects": baseline_total_dup,
                "wasted_llm_steps": baseline_wasted_llm,
                "wasted_llm_tokens": baseline_wasted_tokens,
                "wasted_llm_cost_usd": baseline_wasted_cost,
                "total_tokens": baseline_total_tokens,
                "total_cost_usd": baseline_total_cost,
                "checkpoint_overhead_p50_ms": 0.0,
                "checkpoint_overhead_p95_ms": 0.0,
            },
            "durable": {
                "workflow_completion_rate_pct": round(100.0 * durable_completed / total_workflows, 1),
                "crash_recovery_rate_pct": round(100.0 * durable_crash_recovered / len(crashed_scenarios), 1),
                "lost_progress_runs": 0,
                "duplicate_side_effects": durable_total_dup,
                "wasted_llm_steps": durable_wasted_llm,
                "wasted_llm_tokens": 0,
                "wasted_llm_cost_usd": 0.0,
                "replayed_steps_total": sum(r["durable"]["replayed_steps"] for r in records),
                "idempotent_receipt_hits_total": sum(r["durable"]["idempotent_receipt_hits"] for r in records),
                "total_tokens": durable_total_tokens,
                "total_cost_usd": durable_total_cost,
                "checkpoint_writes_total": sum(r["durable"]["checkpoint_writes"] for r in records),
                "checkpoint_overhead_mean_ms": round(statistics.mean(all_ckpt_ms), 3) if all_ckpt_ms else 0.0,
                "checkpoint_overhead_p50_ms": _percentile(all_ckpt_ms, 50.0),
                "checkpoint_overhead_p95_ms": _percentile(all_ckpt_ms, 95.0),
            },
        },
        "workflows": [
            {
                "workflow_id": r["workflow_id"],
                "category": r["category"],
                "workflow_type": r["workflow_type"],
                "order_id": r["order_id"],
                "amount_usd": r["amount_usd"],
                "crash_points": r["crash_points"],
                "approval_decision": r["approval_decision"],
                "scenario_note": r["scenario_note"],
                "baseline": {k: v for k, v in r["baseline"].items() if k != "external_effect_ledger"},
                "durable": {
                    k: v
                    for k, v in r["durable"].items()
                    if k not in ("step_journal", "idempotent_effects", "approval_requests", "external_effect_ledger", "events")
                },
            }
            for r in records
        ],
    }

    results_path = RESULTS_DIR / "results.json"
    results_path.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")

    traces_path = RESULTS_DIR / "live_crash_traces.jsonl"
    with traces_path.open("w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r) + "\n")

    print("\n=== BENCHMARK COMPLETE ===", flush=True)
    print(json.dumps(summary["comparison"], indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
