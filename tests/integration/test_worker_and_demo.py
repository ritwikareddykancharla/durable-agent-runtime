"""Additional unit & integration tests for worker CLI, demo endpoint, and full Postgres DDL parity."""

from __future__ import annotations

import signal
import subprocess
import sys
from pathlib import Path

from fastapi.testclient import TestClient

from durable_agent.api import create_app
from durable_agent.models import RunStatus, WorkflowInput
from durable_agent.store import (
    SCHEMA_TABLES_SQLITE,
    DurableStateStore,
    translate_ddl_for_postgres,
)


def test_all_schema_tables_translate_cleanly_for_postgres() -> None:
    pg_ddls = [translate_ddl_for_postgres(stmt) for stmt in SCHEMA_TABLES_SQLITE]
    combined = "\n".join(pg_ddls)
    assert "AUTOINCREMENT" not in combined
    assert "BIGSERIAL PRIMARY KEY" in combined
    for table in (
        "runs",
        "step_journal",
        "idempotent_effects",
        "approval_requests",
        "worker_leases",
        "external_effect_ledger",
        "run_events",
    ):
        assert f"CREATE TABLE IF NOT EXISTS {table}" in combined


def test_worker_cli_single_shot_claims_pending_run(tmp_path: Path) -> None:
    dsn = f"sqlite:///{tmp_path / 'cli_worker.db'}"
    store = DurableStateStore(dsn)
    wf = WorkflowInput(
        workflow_id="CLI-01",
        workflow_type="fulfillment",
        order_id="ORD-CLI-01",
        customer_id="CUST-CLI-01",
        amount_usd=110.0,
        reason="CLI single-shot claim test",
        instructions="Reserve inventory, update ledger, email customer.",
    )
    run = store.create_run(wf)

    res = subprocess.run(
        [
            sys.executable,
            "-m",
            "durable_agent.worker",
            "--dsn",
            dsn,
            "--llm-mode",
            "offline",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0, res.stderr
    done = store.get_run(run.run_id)
    assert done is not None
    assert done.status == RunStatus.COMPLETED
    assert len(store.list_external_effects(run.run_id)) == 3


def test_api_demo_sigkill_replay_endpoint(tmp_path: Path) -> None:
    app = create_app(dsn=f"sqlite:///{tmp_path / 'demo.db'}", llm_mode="offline")
    client = TestClient(app)

    resp = client.post("/demo/sigkill-replay?crash_point=after_tool_before_journal")
    assert resp.status_code == 200
    body = resp.json()
    assert body["run"]["status"] == "COMPLETED"
    outcome = body["demo_outcome"]
    assert outcome["duplicate_effects"] == 0
    assert outcome["idempotent_receipt_hits"] >= 1
    assert len(outcome["crashes"]) == 1
    assert outcome["crashes"][0]["exit_code"] == -signal.SIGKILL
    assert outcome["worker_pids"][0] != outcome["worker_pids"][1]
