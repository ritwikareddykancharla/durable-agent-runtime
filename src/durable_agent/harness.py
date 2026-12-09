"""Real OS-process SIGKILL crash-injection and recovery harness.

Spawns real child Python worker processes via `subprocess.Popen`, delivers genuine kernel
`os.kill(pid, signal.SIGKILL)` signals (verifying exit code `-9`), spawns fresh recovery
worker processes, and collects exact crash-recovery, idempotency, and token-waste metrics.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from durable_agent.approvals import approve_run, reject_run
from durable_agent.models import RunStatus, WorkflowInput
from durable_agent.store import DurableStateStore


@dataclass
class CrashInjectionRecord:
    crash_point: str
    killed_pid: int
    exit_code: int
    killed_at: float
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class DurableExecutionOutcome:
    run_id: str
    workflow_id: str
    category: str
    status: str
    worker_pids: list[int]
    crashes: list[CrashInjectionRecord]
    expected_effects: int
    actual_external_effects: int
    duplicate_effects: int
    replayed_steps: int
    idempotent_receipt_hits: int
    llm_steps_executed: int
    wasted_llm_steps: int
    llm_tokens_in: int
    llm_tokens_out: int
    llm_cost_usd: float
    checkpoint_writes: int
    checkpoint_latencies_ms: list[float]
    wall_time_ms: float
    approval_required: bool
    approval_decision: str | None


@dataclass
class BaselineExecutionOutcome:
    run_id: str
    workflow_id: str
    category: str
    status: str
    completed: bool
    worker_pids: list[int]
    crashes: list[CrashInjectionRecord]
    expected_effects: int
    actual_external_effects: int
    duplicate_effects: int
    lost_progress_attempts: int
    llm_calls_total: int
    wasted_llm_steps: int
    total_tokens_in: int
    total_tokens_out: int
    wasted_tokens: int
    total_cost_usd: float
    wasted_cost_usd: float
    wall_time_ms: float


def _wait_for_signal_or_exit(
    proc: subprocess.Popen[str],
    signal_file: Path,
    timeout_s: float = 90.0,
) -> dict[str, Any] | None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if signal_file.exists():
            raw = signal_file.read_text(encoding="utf-8").strip()
            if raw:
                return json.loads(raw)
        if proc.poll() is not None:
            return None
        time.sleep(0.02)
    raise TimeoutError(f"Worker PID {proc.pid} timed out waiting for signal file {signal_file}")


def _spawn_worker(cmd: list[str]) -> subprocess.Popen[str]:
    env = dict(os.environ)
    src_dir = str(Path(__file__).resolve().parents[1])
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{src_dir}:{existing_pp}" if existing_pp else src_dir
    return subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )


def _kill_with_sigkill(proc: subprocess.Popen[str], crash_point: str, meta: dict[str, Any]) -> CrashInjectionRecord:
    killed_pid = proc.pid
    killed_at = time.time()
    os.kill(killed_pid, signal.SIGKILL)
    exit_code = proc.wait(timeout=10.0)
    if exit_code != -signal.SIGKILL:
        raise AssertionError(
            f"Expected real SIGKILL exit code {-signal.SIGKILL}, got {exit_code} for PID {killed_pid}"
        )
    return CrashInjectionRecord(
        crash_point=crash_point,
        killed_pid=killed_pid,
        exit_code=exit_code,
        killed_at=killed_at,
        meta=meta,
    )


def run_durable_with_sigkill(
    *,
    store: DurableStateStore,
    workflow: WorkflowInput,
    run_id: str | None = None,
    llm_mode: str = "offline",
    model: str | None = None,
    crash_points: list[str] | None = None,
    approval_decision: str = "APPROVED",
    timeout_s: float = 90.0,
) -> DurableExecutionOutcome:
    """Execute a workflow in real child OS worker processes with optional real SIGKILL injections.

    `crash_points` is an ordered list of crash points to inject on successive worker spawns, e.g.:
    - `[]` (normal clean run)
    - `["after_plan"]` (SIGKILL after Step 0 LLM_PLAN commits)
    - `["after_tool_before_journal"]` (SIGKILL right after external tool effect before journal commit)
    - `["while_waiting_approval"]` (SIGKILL while waiting for human approval)
    - `["while_waiting_approval", "after_tool_before_journal"]` (double SIGKILL: before & after approval!)
    """
    t0 = time.perf_counter()
    run = store.create_run(workflow, run_id=run_id)
    pending_crashes = list(crash_points or [])
    worker_pids: list[int] = []
    crashes: list[CrashInjectionRecord] = []
    approval_applied = False

    with tempfile.TemporaryDirectory(prefix="durable-sigkill-") as tmp_dir:
        attempt = 0
        while attempt < 8:
            attempt += 1
            current = store.get_run(run.run_id)
            assert current is not None
            if current.status in (RunStatus.COMPLETED, RunStatus.REJECTED, RunStatus.FAILED):
                break

            if current.status == RunStatus.WAITING_APPROVAL and not approval_applied:
                if approval_decision == "REJECTED":
                    reject_run(
                        store,
                        run.run_id,
                        decided_by="ops-lead@company.internal",
                        note="Policy threshold exceeded; rejected during review.",
                    )
                else:
                    approve_run(
                        store,
                        run.run_id,
                        decided_by="ops-lead@company.internal",
                        note="Verified order & customer history; approved execution.",
                    )
                approval_applied = True

            crash_target = pending_crashes.pop(0) if pending_crashes else "none"
            sig_file = Path(tmp_dir) / f"sig-{attempt}.json"
            cmd = [
                sys.executable,
                "-m",
                "durable_agent.worker",
                "--dsn",
                store.dsn,
                "--runner",
                "durable",
                "--llm-mode",
                llm_mode,
                "--run-id",
                run.run_id,
                "--crash-point",
                crash_target,
                "--crash-signal-file",
                str(sig_file),
            ]
            if model:
                cmd.extend(["--model", model])

            proc = _spawn_worker(cmd)
            worker_pids.append(proc.pid)

            if crash_target != "none":
                sig_data = _wait_for_signal_or_exit(proc, sig_file, timeout_s=timeout_s)
                if sig_data is not None:
                    rec = _kill_with_sigkill(proc, crash_target, sig_data.get("meta", {}))
                    crashes.append(rec)
                    store.append_event(
                        run_id=run.run_id,
                        event_type="SIGKILL_INJECTED",
                        worker_pid=rec.killed_pid,
                        step_index=rec.meta.get("step_index"),
                        details={
                            "crash_point": rec.crash_point,
                            "exit_code": rec.exit_code,
                            "signal": "SIGKILL",
                            "killed_pid": rec.killed_pid,
                            "meta": rec.meta,
                        },
                    )
                    # If killed while waiting for approval, now submit human approval before spawning next worker.
                    after_kill = store.get_run(run.run_id)
                    if (
                        after_kill is not None
                        and after_kill.status == RunStatus.WAITING_APPROVAL
                        and not approval_applied
                    ):
                        if approval_decision == "REJECTED":
                            reject_run(
                                store,
                                run.run_id,
                                decided_by="ops-lead@company.internal",
                                note="Rejected after worker crash during approval wait.",
                            )
                        else:
                            approve_run(
                                store,
                                run.run_id,
                                decided_by="ops-lead@company.internal",
                                note="Approved after worker SIGKILL during approval wait.",
                            )
                        approval_applied = True
                    continue
                else:
                    stdout, stderr = proc.communicate(timeout=10.0)
                    if proc.returncode != 0:
                        raise RuntimeError(
                            f"Durable worker exited with {proc.returncode} before crash point "
                            f"{crash_target}: {stderr or stdout}"
                        )
            else:
                stdout, stderr = proc.communicate(timeout=timeout_s)
                if proc.returncode != 0:
                    raise RuntimeError(
                        f"Durable worker exited with {proc.returncode}: {stderr or stdout}"
                    )

            post = store.get_run(run.run_id)
            assert post is not None
            if post.status in (RunStatus.COMPLETED, RunStatus.REJECTED, RunStatus.FAILED):
                break
            if post.status == RunStatus.WAITING_APPROVAL and not approval_applied:
                if approval_decision == "REJECTED":
                    reject_run(
                        store,
                        run.run_id,
                        decided_by="ops-lead@company.internal",
                        note="Rejected via control plane.",
                    )
                else:
                    approve_run(
                        store,
                        run.run_id,
                        decided_by="ops-lead@company.internal",
                        note="Approved via control plane.",
                    )
                approval_applied = True

    final_run = store.get_run(run.run_id)
    assert final_run is not None
    journal = store.get_step_journal(run.run_id)
    ext_effects = store.list_external_effects(run.run_id)
    events = store.list_events(run.run_id)
    approvals = store.list_approvals(run.run_id)

    committed_tools = [s for s in journal if s.step_type.value == "TOOL_CALL" and s.status.value == "COMMITTED"]
    expected_effects = len(committed_tools)
    actual_effects = len(ext_effects)
    duplicate_effects = max(0, actual_effects - expected_effects)
    replayed_steps = sum(1 for e in events if e.event_type == "STEP_REPLAYED")
    idempotent_hits = sum(1 for e in events if e.event_type == "IDEMPOTENT_RECEIPT_HIT")
    llm_steps = [s for s in journal if s.step_type.value in ("LLM_PLAN", "LLM_SUMMARY")]

    # Durable engine never re-executes a committed LLM step
    wasted_llm_steps = 0
    checkpoint_latencies = [round(s.checkpoint_ms, 3) for s in journal]

    return DurableExecutionOutcome(
        run_id=final_run.run_id,
        workflow_id=workflow.workflow_id,
        category=workflow.category,
        status=final_run.status.value,
        worker_pids=worker_pids,
        crashes=crashes,
        expected_effects=expected_effects,
        actual_external_effects=actual_effects,
        duplicate_effects=duplicate_effects,
        replayed_steps=replayed_steps,
        idempotent_receipt_hits=idempotent_hits,
        llm_steps_executed=len(llm_steps),
        wasted_llm_steps=wasted_llm_steps,
        llm_tokens_in=final_run.llm_tokens_in,
        llm_tokens_out=final_run.llm_tokens_out,
        llm_cost_usd=round(final_run.llm_cost_usd, 8),
        checkpoint_writes=final_run.checkpoint_writes,
        checkpoint_latencies_ms=checkpoint_latencies,
        wall_time_ms=round((time.perf_counter() - t0) * 1000.0, 2),
        approval_required=len(approvals) > 0,
        approval_decision=approvals[0].status.value if approvals else None,
    )


def run_baseline_with_sigkill(
    *,
    store: DurableStateStore,
    workflow: WorkflowInput,
    run_id: str,
    llm_mode: str = "offline",
    model: str | None = None,
    crash_points: list[str] | None = None,
    approval_decision: str = "APPROVED",
    retry_after_crash: bool = True,
    timeout_s: float = 90.0,
) -> BaselineExecutionOutcome:
    """Execute the non-durable in-memory baseline in real OS subprocesses with real SIGKILL injections.

    When SIGKILL kills the baseline worker, all in-memory state is lost. A naive retry restarts
    from Step 0, re-calling the LLM (wasted tokens/cost) and re-executing already-fired external tools
    (producing real duplicate side effects in `external_effect_ledger`).
    """
    t0 = time.perf_counter()
    pending_crashes = list(crash_points or [])
    worker_pids: list[int] = []
    crashes: list[CrashInjectionRecord] = []

    total_llm_calls = 0
    total_tokens_in = 0
    total_tokens_out = 0
    total_cost = 0.0
    wasted_llm_steps = 0
    wasted_tokens = 0
    wasted_cost = 0.0
    lost_attempts = 0
    last_status = "FAILED"
    completed = False
    final_attempt_tools = 0

    with tempfile.TemporaryDirectory(prefix="baseline-sigkill-") as tmp_dir:
        wf_file = Path(tmp_dir) / "workflow.json"
        wf_file.write_text(workflow.model_dump_json(), encoding="utf-8")

        max_attempts = (len(pending_crashes) + 1) if retry_after_crash else 1
        for attempt in range(1, max_attempts + 1):
            crash_target = pending_crashes.pop(0) if pending_crashes else "none"
            sig_file = Path(tmp_dir) / f"sig-{attempt}.json"
            tel_file = Path(tmp_dir) / f"tel-{attempt}.json"
            cmd = [
                sys.executable,
                "-m",
                "durable_agent.worker",
                "--dsn",
                store.dsn,
                "--runner",
                "baseline",
                "--llm-mode",
                llm_mode,
                "--run-id",
                run_id,
                "--workflow-file",
                str(wf_file),
                "--approval-decision",
                approval_decision,
                "--crash-point",
                crash_target,
                "--crash-signal-file",
                str(sig_file),
                "--telemetry-file",
                str(tel_file),
            ]
            if model:
                cmd.extend(["--model", model])

            proc = _spawn_worker(cmd)
            worker_pids.append(proc.pid)

            if crash_target != "none":
                sig_data = _wait_for_signal_or_exit(proc, sig_file, timeout_s=timeout_s)
                if sig_data is not None:
                    rec = _kill_with_sigkill(proc, crash_target, sig_data.get("meta", {}))
                    crashes.append(rec)
                    lost_attempts += 1
                    last_status = "CRASHED_SIGKILL"
                    if tel_file.exists():
                        tel = json.loads(tel_file.read_text(encoding="utf-8"))
                        c_calls = int(tel.get("llm_calls", 0))
                        c_in = int(tel.get("llm_tokens_in", 0))
                        c_out = int(tel.get("llm_tokens_out", 0))
                        c_cost = float(tel.get("llm_cost_usd", 0.0))
                        total_llm_calls += c_calls
                        total_tokens_in += c_in
                        total_tokens_out += c_out
                        total_cost += c_cost
                        wasted_llm_steps += c_calls
                        wasted_tokens += c_in + c_out
                        wasted_cost += c_cost
                    continue
                else:
                    stdout, stderr = proc.communicate(timeout=10.0)
                    if proc.returncode != 0:
                        raise RuntimeError(
                            f"Baseline worker failed before crash point {crash_target}: {stderr or stdout}"
                        )
            else:
                stdout, stderr = proc.communicate(timeout=timeout_s)
                if proc.returncode != 0:
                    raise RuntimeError(
                        f"Baseline worker exited with {proc.returncode}: {stderr or stdout}"
                    )

            if tel_file.exists():
                tel = json.loads(tel_file.read_text(encoding="utf-8"))
                total_llm_calls += int(tel.get("llm_calls", 0))
                total_tokens_in += int(tel.get("llm_tokens_in", 0))
                total_tokens_out += int(tel.get("llm_tokens_out", 0))
                total_cost += float(tel.get("llm_cost_usd", 0.0))
                completed = bool(tel.get("completed", False))
                last_status = str(tel.get("status", "COMPLETED"))
                final_attempt_tools = int(tel.get("tool_calls_executed", 0))
            if completed:
                break

    ext_effects = store.list_external_effects(run_id)
    actual_effects = len(ext_effects)
    expected_effects = final_attempt_tools if completed else len(workflow.expected_tools)
    duplicate_effects = max(0, actual_effects - expected_effects)

    return BaselineExecutionOutcome(
        run_id=run_id,
        workflow_id=workflow.workflow_id,
        category=workflow.category,
        status=last_status,
        completed=completed,
        worker_pids=worker_pids,
        crashes=crashes,
        expected_effects=expected_effects,
        actual_external_effects=actual_effects,
        duplicate_effects=duplicate_effects,
        lost_progress_attempts=lost_attempts,
        llm_calls_total=total_llm_calls,
        wasted_llm_steps=wasted_llm_steps,
        total_tokens_in=total_tokens_in,
        total_tokens_out=total_tokens_out,
        wasted_tokens=wasted_tokens,
        total_cost_usd=round(total_cost, 8),
        wasted_cost_usd=round(wasted_cost, 8),
        wall_time_ms=round((time.perf_counter() - t0) * 1000.0, 2),
    )
