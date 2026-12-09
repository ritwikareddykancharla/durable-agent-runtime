"""Generate doc/architecture.excalidraw for Durable Agent Runtime."""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from excal import (
    BG_BLUE,
    BG_GRAY,
    BG_GREEN,
    BG_ORANGE,
    BG_RED,
    BG_VIOLET,
    BG_YELLOW,
    GRAY,
    RED,
    STROKE_BLUE,
    STROKE_GREEN,
    STROKE_VIOLET,
    STROKE_YELLOW,
    Diagram,
)


def build() -> Diagram:
    d = Diagram()
    d.title(
        "Durable Agent Runtime — Checkpoints, Idempotent Tools & Real SIGKILL Recovery",
        "Postgres / SQLite WAL append-only store · Fencing leases · Deterministic SHA-256 receipts · Human approval gate",
        x=50,
        y=20,
    )

    # Top-left: Control Plane
    d.group(50, 125, 280, 290, "Control Plane (FastAPI)", color=STROKE_BLUE)
    d.box(
        "api",
        72,
        165,
        236,
        92,
        "REST API & Inspector UI\nPOST /runs · GET /runs/{id}\nPOST /demo/sigkill-replay",
        bg=BG_BLUE,
        stroke=STROKE_BLUE,
        size=14,
    )
    d.box(
        "approve",
        72,
        290,
        236,
        95,
        "Human Approval Gate\nPOST /runs/{id}/approve\nPOST /runs/{id}/reject",
        bg=BG_YELLOW,
        stroke=STROKE_YELLOW,
        size=14,
    )

    # Center: OS Worker Pool + Crash Recovery
    d.group(390, 125, 440, 345, "OS Worker Processes (subprocess.Popen)", color=STROKE_VIOLET)
    d.box(
        "worker1",
        412,
        165,
        186,
        92,
        "Worker Process A\n(PID 41203)\nAcquires Fencing Lease",
        bg=BG_VIOLET,
        stroke=STROKE_VIOLET,
        size=14,
    )
    d.box(
        "sigkill",
        622,
        165,
        186,
        92,
        "REAL OS SIGKILL\nos.kill(pid, -9)\nMid-Run Crash!",
        bg=BG_RED,
        stroke=RED,
        size=14,
        dashed=True,
        text_color=RED,
    )
    d.box(
        "worker2",
        412,
        305,
        396,
        142,
        "Recovery Worker Process B (New PID 41289)\n1. Detects dead PID -> Reclaims Lease (token + 1)\n2. Replays committed step_journal (0 wasted LLM)\n3. Hits idempotent_effects cache (0 duplicate tools)",
        bg=BG_GREEN,
        stroke=STROKE_GREEN,
        size=14,
    )

    # Right: External Reasoning & Side-Effecting Tools
    d.group(890, 125, 310, 345, "External LLM & Side Effects", color=GRAY)
    d.box(
        "hf",
        912,
        165,
        266,
        92,
        "HF Inference Router\nQwen/Qwen2.5-72B-Instruct\nStep 0 Plan & Final Summary",
        bg=BG_GRAY,
        size=14,
    )
    d.box(
        "tools",
        912,
        305,
        266,
        142,
        "Idempotent Tool Executor\nkey = sha256(run|step|tool|args)\nreserve_inventory · issue_refund\nupdate_ledger · suspend_account",
        bg=BG_ORANGE,
        stroke=STROKE_YELLOW,
        size=14,
    )

    # Bottom: Durable WAL State Store
    d.group(50, 545, 1150, 195, "Append-Only Durable State Store (PostgreSQL / SQLite WAL · synchronous=FULL)", color=STROKE_GREEN)
    d.box(
        "runs_tbl",
        72,
        590,
        200,
        126,
        "runs & worker_leases\nstatus · current_step\nworker_pid · expires_at\nfencing_token",
        bg=BG_BLUE,
        stroke=STROKE_BLUE,
        size=13,
    )
    d.box(
        "journal_tbl",
        298,
        590,
        215,
        126,
        "step_journal\nUNIQUE(run_id, step_index)\nLLM plans · tool receipts\ntokens · checkpoint_ms",
        bg=BG_GREEN,
        stroke=STROKE_GREEN,
        size=13,
    )
    d.box(
        "idem_tbl",
        539,
        590,
        218,
        126,
        "idempotent_effects\nPK(idempotency_key)\nON CONFLICT DO NOTHING\nimmutable receipt cache",
        bg=BG_ORANGE,
        stroke=STROKE_YELLOW,
        size=13,
    )
    d.box(
        "apr_tbl",
        783,
        590,
        192,
        126,
        "approval_requests\nWAITING_APPROVAL\nrefund > $250\nsuspend_account",
        bg=BG_YELLOW,
        stroke=STROKE_YELLOW,
        size=13,
    )
    d.box(
        "ledger_tbl",
        1001,
        590,
        177,
        126,
        "external_effect_ledger\n& run_events\naudit proof:\n0 duplicates",
        bg=BG_GRAY,
        size=13,
    )

    # Clean non-crossing orthogonal arrows
    # 1. API -> Worker A (claim)
    d.arrow([(308, 211), (412, 211)], start="api", end="worker1", label="claim run", label_at=(326, 189), color=STROKE_BLUE)

    # 2. Worker A -> SIGKILL (red dashed)
    d.arrow([(598, 211), (622, 211)], start="worker1", end="sigkill", color=RED, dashed=True)

    # 3. SIGKILL -> Worker B (red dashed recovery)
    d.arrow([(715, 257), (715, 305)], start="sigkill", end="worker2", label="new PID spawned", label_at=(724, 270), color=RED, dashed=True)

    # 4. Worker A -> HF Router (routed neatly above group header)
    d.arrow([(505, 165), (505, 96), (1045, 96), (1045, 165)], start="worker1", end="hf", label="Step 0 LLM_PLAN & Final Summary", label_at=(685, 74), color=STROKE_VIOLET)

    # 5. Worker B -> Idempotent Tools
    d.arrow([(808, 376), (912, 376)], start="worker2", end="tools", label="exec / hit", label_at=(828, 354), color=STROKE_GREEN)

    # 6. API -> runs_tbl (left margin highway)
    d.arrow([(72, 211), (20, 211), (20, 653), (72, 653)], start="api", end="runs_tbl", label="enqueue", label_at=(26, 448), color=STROKE_BLUE)

    # 7. Approve -> apr_tbl (dedicated channel at y=496)
    d.arrow([(190, 385), (190, 496), (879, 496), (879, 590)], start="approve", end="apr_tbl", label="approve / reject -> re-queue PENDING", label_at=(206, 474), color=STROKE_YELLOW)

    # 8. Worker B <-> step_journal (vertical straight down)
    d.arrow([(470, 447), (470, 590)], start="worker2", end="journal_tbl", label="replay / commit", label_at=(358, 514), color=STROKE_GREEN, both=True)

    # 9. Tools -> idempotent_effects (dedicated right-side channel at y=516)
    d.arrow([(1045, 447), (1045, 516), (648, 516), (648, 590)], start="tools", end="idem_tbl", label="UNIQUE(idempotency_key)", label_at=(882, 494), color=STROKE_YELLOW)

    # 10. Tools -> external_effect_ledger (only on first insert)
    d.arrow([(1130, 447), (1130, 590)], start="tools", end="ledger_tbl", label="1st exec", label_at=(1138, 514), color=GRAY)

    return d


if __name__ == "__main__":
    out = Path(__file__).resolve().parent / "architecture.excalidraw"
    build().save(str(out))
    print(f"Wrote {out}")
