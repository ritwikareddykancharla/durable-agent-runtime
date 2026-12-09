"""Real OS-process worker for durable agent execution and SIGKILL crash-recovery testing.

Run standalone as:
    python -m durable_agent.worker --dsn sqlite:///durable_agent.db --run-id <RUN_ID>
or in daemon polling mode:
    python -m durable_agent.worker --dsn sqlite:///durable_agent.db --daemon
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any

from durable_agent.engine import DurableAgentEngine, InMemoryBaselineEngine
from durable_agent.llm import build_llm
from durable_agent.models import WorkflowInput
from durable_agent.store import DurableStateStore


def _make_crash_hook(target_point: str | None, signal_file: str | None):
    """Build a barrier hook that notifies the parent harness when the target crash point is reached.

    The worker intentionally blocks at the exact mid-run instruction until the parent harness
    terminates this OS process via `os.kill(pid, signal.SIGKILL)` (exit code -9).
    """
    if not target_point or target_point == "none" or not signal_file:
        return None

    def _hook(point: str, meta: dict[str, Any]) -> None:
        if point != target_point:
            return
        payload = {
            "pid": os.getpid(),
            "crash_point": point,
            "timestamp": time.time(),
            "meta": meta,
        }
        sig_path = Path(signal_file)
        sig_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = sig_path.with_suffix(".tmp")
        tmp_path.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp_path, sig_path)
        # Hold here so the parent harness delivers a real OS SIGKILL (kill -9).
        # Safety timeout prevents orphaned processes if the parent dies unexpectedly.
        deadline = time.time() + 30.0
        while time.time() < deadline:
            time.sleep(0.05)

    return _hook


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Durable Agent Runtime OS Worker")
    parser.add_argument("--dsn", default=os.environ.get("DATABASE_URL", "sqlite:///durable_agent.db"))
    parser.add_argument("--runner", choices=("durable", "baseline"), default="durable")
    parser.add_argument("--llm-mode", choices=("offline", "hf"), default="offline")
    parser.add_argument("--model", default=None)
    parser.add_argument("--run-id", default=None)
    parser.add_argument("--daemon", action="store_true")
    parser.add_argument("--poll-interval", type=float, default=0.5)
    parser.add_argument("--lease-ttl", type=float, default=30.0)
    parser.add_argument(
        "--crash-point",
        choices=("none", "after_plan", "after_tool_before_journal", "while_waiting_approval"),
        default="none",
    )
    parser.add_argument("--crash-signal-file", default=None)
    parser.add_argument("--workflow-file", default=None)
    parser.add_argument("--approval-decision", choices=("APPROVED", "REJECTED"), default="APPROVED")
    parser.add_argument("--telemetry-file", default=None)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    store = DurableStateStore(args.dsn)
    llm = build_llm(mode=args.llm_mode, model=args.model)
    crash_hook = _make_crash_hook(args.crash_point, args.crash_signal_file)
    pid = os.getpid()
    worker_id = f"worker-{pid}"

    if args.runner == "baseline":
        if not args.workflow_file or not args.run_id:
            print("baseline runner requires --workflow-file and --run-id", file=sys.stderr)
            return 2
        wf_data = json.loads(Path(args.workflow_file).read_text(encoding="utf-8"))
        workflow = WorkflowInput.model_validate(wf_data)
        baseline = InMemoryBaselineEngine(store, llm)
        baseline.execute_once(
            run_id=args.run_id,
            workflow=workflow,
            approval_decision=args.approval_decision,
            crash_hook=crash_hook,
            telemetry_file=args.telemetry_file,
        )
        return 0

    engine = DurableAgentEngine(store, llm)

    if args.run_id:
        engine.execute_run(
            args.run_id,
            worker_id=worker_id,
            worker_pid=pid,
            crash_hook=crash_hook,
            lease_ttl_s=args.lease_ttl,
        )
        return 0

    if args.daemon:
        while True:
            claimed = store.claim_next_run(
                worker_id=worker_id, worker_pid=pid, lease_ttl_s=args.lease_ttl
            )
            if claimed is not None:
                run_rec, _ = claimed
                engine.execute_run(
                    run_rec.run_id,
                    worker_id=worker_id,
                    worker_pid=pid,
                    crash_hook=crash_hook,
                    lease_ttl_s=args.lease_ttl,
                )
            else:
                time.sleep(args.poll_interval)

    # Single-shot claim next run
    claimed = store.claim_next_run(worker_id=worker_id, worker_pid=pid, lease_ttl_s=args.lease_ttl)
    if claimed is not None:
        run_rec, _ = claimed
        engine.execute_run(
            run_rec.run_id,
            worker_id=worker_id,
            worker_pid=pid,
            crash_hook=crash_hook,
            lease_ttl_s=args.lease_ttl,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
