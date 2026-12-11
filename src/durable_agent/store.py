"""Relational durable state store supporting SQLite WAL and a PostgreSQL (psycopg) adapter.

Both backends share the exact same relational schema:
- runs
- step_journal
- idempotent_effects
- approval_requests
- worker_leases
- external_effect_ledger (downstream system audit log for verifying 0 duplicates)
- run_events (chronological timeline for crash-recovery inspection)
"""

from __future__ import annotations

import json
import os
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from durable_agent.models import (
    ApprovalRequest,
    ApprovalStatus,
    ExternalEffectRecord,
    IdempotentEffect,
    RunEvent,
    RunRecord,
    RunStatus,
    StepJournalEntry,
    StepStatus,
    StepType,
    WorkerLease,
    WorkflowInput,
)

SCHEMA_TABLES_SQLITE: tuple[str, ...] = (
    """
    CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        workflow_type TEXT NOT NULL,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL,
        output_json TEXT,
        current_step_index INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at DOUBLE PRECISION,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        llm_tokens_in INTEGER NOT NULL DEFAULT 0,
        llm_tokens_out INTEGER NOT NULL DEFAULT 0,
        llm_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        checkpoint_writes INTEGER NOT NULL DEFAULT 0,
        total_checkpoint_ms DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        created_at DOUBLE PRECISION NOT NULL,
        updated_at DOUBLE PRECISION NOT NULL,
        completed_at DOUBLE PRECISION,
        error TEXT
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS step_journal (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        step_type TEXT NOT NULL,
        step_name TEXT NOT NULL,
        status TEXT NOT NULL,
        input_json TEXT NOT NULL,
        output_json TEXT NOT NULL,
        idempotency_key TEXT,
        worker_id TEXT NOT NULL,
        worker_pid INTEGER NOT NULL,
        llm_tokens_in INTEGER NOT NULL DEFAULT 0,
        llm_tokens_out INTEGER NOT NULL DEFAULT 0,
        llm_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        checkpoint_ms DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        idempotent_receipt_hit INTEGER NOT NULL DEFAULT 0,
        created_at DOUBLE PRECISION NOT NULL,
        UNIQUE(run_id, step_index)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS idempotent_effects (
        idempotency_key TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        args_json TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        external_ref TEXT NOT NULL,
        executed_by_pid INTEGER NOT NULL,
        created_at DOUBLE PRECISION NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS approval_requests (
        approval_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        action_name TEXT NOT NULL,
        risk_reason TEXT NOT NULL,
        amount_usd DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        decided_by TEXT,
        decision_note TEXT,
        created_at DOUBLE PRECISION NOT NULL,
        decided_at DOUBLE PRECISION,
        UNIQUE(run_id, step_index)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS worker_leases (
        run_id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL,
        worker_pid INTEGER NOT NULL,
        acquired_at DOUBLE PRECISION NOT NULL,
        heartbeat_at DOUBLE PRECISION NOT NULL,
        expires_at DOUBLE PRECISION NOT NULL,
        fencing_token INTEGER NOT NULL DEFAULT 1
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS external_effect_ledger (
        effect_id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        idempotency_key TEXT,
        tool_name TEXT NOT NULL,
        external_ref TEXT NOT NULL,
        amount_usd DOUBLE PRECISION NOT NULL DEFAULT 0.0,
        payload_json TEXT NOT NULL,
        worker_pid INTEGER NOT NULL,
        created_at DOUBLE PRECISION NOT NULL
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS run_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        worker_pid INTEGER,
        step_index INTEGER,
        details_json TEXT NOT NULL,
        created_at DOUBLE PRECISION NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_step_journal_run ON step_journal(run_id, step_index)",
    "CREATE INDEX IF NOT EXISTS idx_effects_run ON idempotent_effects(run_id, step_index)",
    "CREATE INDEX IF NOT EXISTS idx_ledger_run ON external_effect_ledger(run_id)",
    "CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, event_id)",
)


def is_postgres_dsn(dsn: str) -> bool:
    return dsn.startswith(("postgres://", "postgresql://"))


def translate_ddl_for_postgres(ddl: str) -> str:
    return ddl.replace("INTEGER PRIMARY KEY AUTOINCREMENT", "BIGSERIAL PRIMARY KEY")


def translate_sql_for_postgres(sql: str) -> str:
    """Translate SQLite '?' positional placeholders to psycopg '%s' outside quoted strings."""
    out: list[str] = []
    in_single = False
    for ch in sql:
        if ch == "'":
            in_single = not in_single
            out.append(ch)
        elif ch == "?" and not in_single:
            out.append("%s")
        else:
            out.append(ch)
    return "".join(out)


def is_pid_alive(pid: int) -> bool:
    """Return True if a local OS process with `pid` exists and is not a zombie."""
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def canonical_json(data: Any) -> str:
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


class StaleLeaseError(RuntimeError):
    """Raised when a worker attempts a durable write with a superseded fencing token."""


class DurableStateStore:
    """Dual-backend Postgres / SQLite WAL durable state store."""

    def __init__(self, dsn: str | None = None) -> None:
        raw_dsn = dsn or os.environ.get("DATABASE_URL") or "sqlite:///durable_agent.db"
        self.dsn = raw_dsn
        self.backend = "postgres" if is_postgres_dsn(raw_dsn) else "sqlite"
        if self.backend == "sqlite":
            self.sqlite_path = self._resolve_sqlite_path(raw_dsn)
            if self.sqlite_path != ":memory:":
                Path(self.sqlite_path).parent.mkdir(parents=True, exist_ok=True)
        else:
            self.sqlite_path = ""
        self._init_schema()

    @staticmethod
    def _resolve_sqlite_path(dsn: str) -> str:
        if dsn.startswith("sqlite:///"):
            return dsn[len("sqlite:///") :]
        if dsn.startswith("sqlite://"):
            return dsn[len("sqlite://") :]
        return dsn

    @contextmanager
    def _connect(self, write: bool = False) -> Iterator[Any]:
        if self.backend == "sqlite":
            conn = sqlite3.connect(
                self.sqlite_path,
                timeout=15.0,
                isolation_level=None,
            )
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=FULL")
            conn.execute("PRAGMA busy_timeout=10000")
            conn.execute("PRAGMA foreign_keys=ON")
            try:
                if write:
                    conn.execute("BEGIN IMMEDIATE")
                yield conn
                if write:
                    conn.execute("COMMIT")
            except Exception:
                if write:
                    try:
                        conn.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                raise
            finally:
                conn.close()
        else:
            import psycopg
            from psycopg.rows import dict_row

            conn = psycopg.connect(self.dsn, row_factory=dict_row)
            try:
                yield conn
                if write:
                    conn.commit()
            except Exception:
                if write:
                    conn.rollback()
                raise
            finally:
                conn.close()

    def _exec(self, conn: Any, sql: str, params: tuple[Any, ...] = ()) -> Any:
        if self.backend == "postgres":
            pg_sql = translate_sql_for_postgres(sql)
            cur = conn.cursor()
            cur.execute(pg_sql, params)
            return cur
        return conn.execute(sql, params)

    def _init_schema(self) -> None:
        with self._connect(write=True) as conn:
            for stmt in SCHEMA_TABLES_SQLITE:
                ddl = translate_ddl_for_postgres(stmt) if self.backend == "postgres" else stmt
                self._exec(conn, ddl)

    def _insert_event_in_tx(
        self,
        conn: Any,
        run_id: str,
        event_type: str,
        worker_pid: int | None = None,
        step_index: int | None = None,
        details: dict[str, Any] | None = None,
        now: float | None = None,
    ) -> None:
        ts = now if now is not None else time.time()
        self._exec(
            conn,
            """
            INSERT INTO run_events (run_id, event_type, worker_pid, step_index, details_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (run_id, event_type, worker_pid, step_index, canonical_json(details or {}), ts),
        )

    def append_event(
        self,
        run_id: str,
        event_type: str,
        worker_pid: int | None = None,
        step_index: int | None = None,
        details: dict[str, Any] | None = None,
    ) -> None:
        with self._connect(write=True) as conn:
            self._insert_event_in_tx(
                conn,
                run_id=run_id,
                event_type=event_type,
                worker_pid=worker_pid,
                step_index=step_index,
                details=details,
            )

    def create_run(self, workflow: WorkflowInput, run_id: str | None = None) -> RunRecord:
        rid = run_id or f"run-{uuid.uuid4().hex[:12]}"
        now = time.time()
        input_json = canonical_json(workflow.model_dump())
        with self._connect(write=True) as conn:
            self._exec(
                conn,
                """
                INSERT INTO runs (
                    run_id, workflow_id, workflow_type, status, input_json,
                    current_step_index, attempt_count, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)
                """,
                (
                    rid,
                    workflow.workflow_id,
                    workflow.workflow_type,
                    RunStatus.PENDING.value,
                    input_json,
                    now,
                    now,
                ),
            )
            self._insert_event_in_tx(
                conn,
                run_id=rid,
                event_type="RUN_CREATED",
                details={
                    "workflow_id": workflow.workflow_id,
                    "workflow_type": workflow.workflow_type,
                    "order_id": workflow.order_id,
                    "amount_usd": workflow.amount_usd,
                },
                now=now,
            )
        run = self.get_run(rid)
        assert run is not None
        return run

    def get_run(self, run_id: str) -> RunRecord | None:
        with self._connect(write=False) as conn:
            row = self._exec(conn, "SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
            return self._row_to_run(row) if row else None

    def list_runs(self, limit: int = 100) -> list[RunRecord]:
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                "SELECT * FROM runs ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
            return [self._row_to_run(r) for r in rows]

    def acquire_lease_for_run(
        self,
        run_id: str,
        worker_id: str,
        worker_pid: int,
        lease_ttl_s: float = 30.0,
    ) -> WorkerLease | None:
        """Atomically acquire or reclaim a lease for a specific run."""
        now = time.time()
        expires_at = now + lease_ttl_s
        with self._connect(write=True) as conn:
            run_row = self._exec(conn, "SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
            if not run_row:
                return None
            status = run_row["status"]
            if status in (
                RunStatus.COMPLETED.value,
                RunStatus.REJECTED.value,
                RunStatus.FAILED.value,
                RunStatus.WAITING_APPROVAL.value,
            ):
                return None

            lease_row = self._exec(
                conn, "SELECT * FROM worker_leases WHERE run_id = ?", (run_id,)
            ).fetchone()
            reclaimed_from_pid: int | None = None
            prev_attempt_count = int(run_row["attempt_count"])
            fencing_token = max(1, prev_attempt_count + 1)

            if lease_row:
                prev_pid = int(lease_row["worker_pid"])
                prev_expires = float(lease_row["expires_at"])
                prev_owner = str(lease_row["worker_id"])
                fencing_token = max(fencing_token, int(lease_row["fencing_token"]) + 1)
                lease_expired = prev_expires <= now
                owner_dead = (prev_pid != worker_pid) and (not is_pid_alive(prev_pid))
                if not lease_expired and not owner_dead and prev_owner != worker_id:
                    return None
                if owner_dead or lease_expired:
                    reclaimed_from_pid = prev_pid
                self._exec(
                    conn,
                    """
                    UPDATE worker_leases
                    SET worker_id = ?, worker_pid = ?, acquired_at = ?, heartbeat_at = ?,
                        expires_at = ?, fencing_token = ?
                    WHERE run_id = ?
                    """,
                    (worker_id, worker_pid, now, now, expires_at, fencing_token, run_id),
                )
            else:
                self._exec(
                    conn,
                    """
                    INSERT INTO worker_leases (
                        run_id, worker_id, worker_pid, acquired_at, heartbeat_at, expires_at, fencing_token
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (run_id, worker_id, worker_pid, now, now, expires_at, fencing_token),
                )

            self._exec(
                conn,
                """
                UPDATE runs
                SET status = ?, lease_owner = ?, lease_expires_at = ?,
                    attempt_count = attempt_count + 1, updated_at = ?
                WHERE run_id = ?
                """,
                (RunStatus.RUNNING.value, worker_id, expires_at, now, run_id),
            )
            if reclaimed_from_pid is not None:
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type="LEASE_RECLAIMED",
                    worker_pid=worker_pid,
                    details={
                        "worker_id": worker_id,
                        "previous_pid": reclaimed_from_pid,
                        "fencing_token": fencing_token,
                        "reason": "dead_worker_pid_or_expired_lease",
                    },
                    now=now,
                )
            else:
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type="LEASE_ACQUIRED",
                    worker_pid=worker_pid,
                    details={"worker_id": worker_id, "fencing_token": fencing_token},
                    now=now,
                )
            return WorkerLease(
                run_id=run_id,
                worker_id=worker_id,
                worker_pid=worker_pid,
                acquired_at=now,
                heartbeat_at=now,
                expires_at=expires_at,
                fencing_token=fencing_token,
            )

    def claim_next_run(
        self,
        worker_id: str,
        worker_pid: int,
        lease_ttl_s: float = 30.0,
    ) -> tuple[RunRecord, WorkerLease] | None:
        """Find the oldest claimable PENDING or orphaned RUNNING run and lease it."""
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                """
                SELECT run_id FROM runs
                WHERE status IN (?, ?)
                ORDER BY created_at ASC
                """,
                (RunStatus.PENDING.value, RunStatus.RUNNING.value),
            ).fetchall()
        for row in rows:
            rid = str(row["run_id"])
            lease = self.acquire_lease_for_run(
                rid, worker_id=worker_id, worker_pid=worker_pid, lease_ttl_s=lease_ttl_s
            )
            if lease is not None:
                run = self.get_run(rid)
                if run is not None:
                    return run, lease
        return None

    def _assert_fencing_token(
        self,
        conn: Any,
        run_id: str,
        expected_fencing_token: int | None,
    ) -> None:
        if expected_fencing_token is None:
            return
        row = self._exec(
            conn,
            "SELECT fencing_token FROM worker_leases WHERE run_id = ?",
            (run_id,),
        ).fetchone()
        actual = int(row["fencing_token"]) if row is not None else None
        if actual != expected_fencing_token:
            raise StaleLeaseError(
                f"Stale fencing token for run {run_id}: expected {expected_fencing_token}, actual {actual}"
            )

    def renew_lease(
        self,
        run_id: str,
        worker_id: str,
        expected_fencing_token: int,
        lease_ttl_s: float = 30.0,
    ) -> bool:
        """Extend an active worker lease heartbeat/expiry only if fencing_token still matches."""
        now = time.time()
        expires_at = now + lease_ttl_s
        with self._connect(write=True) as conn:
            cur = self._exec(
                conn,
                """
                UPDATE worker_leases
                SET heartbeat_at = ?, expires_at = ?
                WHERE run_id = ? AND worker_id = ? AND fencing_token = ?
                """,
                (now, expires_at, run_id, worker_id, expected_fencing_token),
            )
            if cur.rowcount != 1:
                return False
            self._exec(
                conn,
                """
                UPDATE runs
                SET lease_expires_at = ?, updated_at = ?
                WHERE run_id = ? AND lease_owner = ?
                """,
                (expires_at, now, run_id, worker_id),
            )
            return True

    def release_lease(self, run_id: str, worker_id: str) -> None:
        now = time.time()
        with self._connect(write=True) as conn:
            self._exec(
                conn,
                "DELETE FROM worker_leases WHERE run_id = ? AND worker_id = ?",
                (run_id, worker_id),
            )
            self._exec(
                conn,
                """
                UPDATE runs
                SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
                WHERE run_id = ? AND lease_owner = ?
                """,
                (now, run_id, worker_id),
            )

    def get_lease(self, run_id: str) -> WorkerLease | None:
        with self._connect(write=False) as conn:
            row = self._exec(
                conn, "SELECT * FROM worker_leases WHERE run_id = ?", (run_id,)
            ).fetchone()
            if not row:
                return None
            return WorkerLease(
                run_id=row["run_id"],
                worker_id=row["worker_id"],
                worker_pid=int(row["worker_pid"]),
                acquired_at=float(row["acquired_at"]),
                heartbeat_at=float(row["heartbeat_at"]),
                expires_at=float(row["expires_at"]),
                fencing_token=int(row["fencing_token"]),
            )

    def get_step_journal(self, run_id: str) -> list[StepJournalEntry]:
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                "SELECT * FROM step_journal WHERE run_id = ? ORDER BY step_index ASC",
                (run_id,),
            ).fetchall()
            return [self._row_to_step(r) for r in rows]

    def get_step(self, run_id: str, step_index: int) -> StepJournalEntry | None:
        with self._connect(write=False) as conn:
            row = self._exec(
                conn,
                "SELECT * FROM step_journal WHERE run_id = ? AND step_index = ?",
                (run_id, step_index),
            ).fetchone()
            return self._row_to_step(row) if row else None

    def commit_step(
        self,
        *,
        run_id: str,
        step_index: int,
        step_type: StepType,
        step_name: str,
        status: StepStatus,
        input_data: dict[str, Any],
        output_data: dict[str, Any],
        worker_id: str,
        worker_pid: int,
        idempotency_key: str | None = None,
        llm_tokens_in: int = 0,
        llm_tokens_out: int = 0,
        llm_cost_usd: float = 0.0,
        latency_ms: float = 0.0,
        idempotent_receipt_hit: bool = False,
        expected_fencing_token: int | None = None,
    ) -> tuple[StepJournalEntry, float]:
        """Atomically persist a step checkpoint and update run aggregates.

        Returns `(entry, total_ms)` where `total_ms` is the wall-clock transaction duration
        including commit. Note: the stored `checkpoint_ms` column records pre-commit write
        timing (matching the recorded 30-workflow benchmark), while duplicate `(run_id, step_index)`
        inserts are treated as idempotent no-ops without double-counting run aggregates.
        """
        t0 = time.perf_counter()
        now = time.time()
        in_json = canonical_json(input_data)
        out_json = canonical_json(output_data)

        with self._connect(write=True) as conn:
            self._assert_fencing_token(conn, run_id, expected_fencing_token)
            cur = self._exec(
                conn,
                """
                INSERT INTO step_journal (
                    run_id, step_index, step_type, step_name, status,
                    input_json, output_json, idempotency_key, worker_id, worker_pid,
                    llm_tokens_in, llm_tokens_out, llm_cost_usd, latency_ms,
                    checkpoint_ms, idempotent_receipt_hit, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_id, step_index) DO NOTHING
                """,
                (
                    run_id,
                    step_index,
                    step_type.value,
                    step_name,
                    status.value,
                    in_json,
                    out_json,
                    idempotency_key,
                    worker_id,
                    worker_pid,
                    llm_tokens_in,
                    llm_tokens_out,
                    llm_cost_usd,
                    latency_ms,
                    0.0,
                    1 if idempotent_receipt_hit else 0,
                    now,
                ),
            )
            if cur.rowcount == 1:
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                self._exec(
                    conn,
                    "UPDATE step_journal SET checkpoint_ms = ? WHERE run_id = ? AND step_index = ?",
                    (round(elapsed_ms, 3), run_id, step_index),
                )
                self._exec(
                    conn,
                    """
                    UPDATE runs
                    SET current_step_index = CASE
                            WHEN current_step_index < ? THEN ?
                            ELSE current_step_index
                        END,
                        llm_tokens_in = llm_tokens_in + ?,
                        llm_tokens_out = llm_tokens_out + ?,
                        llm_cost_usd = llm_cost_usd + ?,
                        checkpoint_writes = checkpoint_writes + 1,
                        total_checkpoint_ms = total_checkpoint_ms + ?,
                        updated_at = ?
                    WHERE run_id = ?
                    """,
                    (
                        step_index + 1,
                        step_index + 1,
                        llm_tokens_in,
                        llm_tokens_out,
                        llm_cost_usd,
                        round(elapsed_ms, 3),
                        now,
                        run_id,
                    ),
                )
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type="STEP_COMMITTED",
                    worker_pid=worker_pid,
                    step_index=step_index,
                    details={
                        "step_type": step_type.value,
                        "step_name": step_name,
                        "status": status.value,
                        "idempotency_key": idempotency_key,
                        "idempotent_receipt_hit": idempotent_receipt_hit,
                        "checkpoint_ms": round(elapsed_ms, 3),
                        "llm_tokens_in": llm_tokens_in,
                        "llm_tokens_out": llm_tokens_out,
                    },
                    now=now,
                )

        total_ms = round((time.perf_counter() - t0) * 1000.0, 3)
        entry = self.get_step(run_id, step_index)
        assert entry is not None
        return entry, total_ms

    def get_idempotent_effect(self, idempotency_key: str) -> IdempotentEffect | None:
        with self._connect(write=False) as conn:
            row = self._exec(
                conn,
                "SELECT * FROM idempotent_effects WHERE idempotency_key = ?",
                (idempotency_key,),
            ).fetchone()
            return self._row_to_effect(row) if row else None

    def list_idempotent_effects(self, run_id: str) -> list[IdempotentEffect]:
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                "SELECT * FROM idempotent_effects WHERE run_id = ? ORDER BY step_index ASC",
                (run_id,),
            ).fetchall()
            return [self._row_to_effect(r) for r in rows]

    def record_idempotent_effect(
        self,
        *,
        idempotency_key: str,
        run_id: str,
        step_index: int,
        tool_name: str,
        args_hash: str,
        args_data: dict[str, Any],
        receipt_data: dict[str, Any],
        external_ref: str,
        amount_usd: float,
        worker_pid: int,
        expected_fencing_token: int | None = None,
    ) -> tuple[IdempotentEffect, bool]:
        """Atomically record an idempotent tool effect via UNIQUE(idempotency_key) + ON CONFLICT DO NOTHING.

        Only inserts into `external_effect_ledger` when the key is genuinely new (`rowcount == 1`).
        Returns `(effect, created)`.
        """
        now = time.time()
        args_json = canonical_json(args_data)
        receipt_json = canonical_json(receipt_data)
        created = False

        with self._connect(write=True) as conn:
            self._assert_fencing_token(conn, run_id, expected_fencing_token)
            cur = self._exec(
                conn,
                """
                INSERT INTO idempotent_effects (
                    idempotency_key, run_id, step_index, tool_name, args_hash,
                    args_json, receipt_json, external_ref, executed_by_pid, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(idempotency_key) DO NOTHING
                """,
                (
                    idempotency_key,
                    run_id,
                    step_index,
                    tool_name,
                    args_hash,
                    args_json,
                    receipt_json,
                    external_ref,
                    worker_pid,
                    now,
                ),
            )
            if cur.rowcount == 1:
                created = True
                self._exec(
                    conn,
                    """
                    INSERT INTO external_effect_ledger (
                        run_id, idempotency_key, tool_name, external_ref,
                        amount_usd, payload_json, worker_pid, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id,
                        idempotency_key,
                        tool_name,
                        external_ref,
                        amount_usd,
                        receipt_json,
                        worker_pid,
                        now,
                    ),
                )
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type="TOOL_EFFECT_EXECUTED",
                    worker_pid=worker_pid,
                    step_index=step_index,
                    details={
                        "tool_name": tool_name,
                        "idempotency_key": idempotency_key,
                        "external_ref": external_ref,
                        "amount_usd": amount_usd,
                    },
                    now=now,
                )
            else:
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type="IDEMPOTENT_RECEIPT_HIT",
                    worker_pid=worker_pid,
                    step_index=step_index,
                    details={
                        "tool_name": tool_name,
                        "idempotency_key": idempotency_key,
                        "prevented_duplicate": True,
                    },
                    now=now,
                )

        effect = self.get_idempotent_effect(idempotency_key)
        assert effect is not None
        return effect, created

    def record_unprotected_external_effect(
        self,
        *,
        run_id: str,
        tool_name: str,
        external_ref: str,
        amount_usd: float,
        payload_data: dict[str, Any],
        worker_pid: int,
    ) -> None:
        """Record a non-idempotent external side effect (used ONLY by the non-durable baseline)."""
        now = time.time()
        with self._connect(write=True) as conn:
            self._exec(
                conn,
                """
                INSERT INTO external_effect_ledger (
                    run_id, idempotency_key, tool_name, external_ref,
                    amount_usd, payload_json, worker_pid, created_at
                ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?)
                """,
                (
                    run_id,
                    tool_name,
                    external_ref,
                    amount_usd,
                    canonical_json(payload_data),
                    worker_pid,
                    now,
                ),
            )

    def list_external_effects(self, run_id: str) -> list[ExternalEffectRecord]:
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                "SELECT * FROM external_effect_ledger WHERE run_id = ? ORDER BY effect_id ASC",
                (run_id,),
            ).fetchall()
            return [
                ExternalEffectRecord(
                    effect_id=int(r["effect_id"]),
                    run_id=r["run_id"],
                    idempotency_key=r["idempotency_key"],
                    tool_name=r["tool_name"],
                    external_ref=r["external_ref"],
                    amount_usd=float(r["amount_usd"]),
                    payload_data=json.loads(r["payload_json"]),
                    worker_pid=int(r["worker_pid"]),
                    created_at=float(r["created_at"]),
                )
                for r in rows
            ]

    def create_or_get_approval_request(
        self,
        *,
        run_id: str,
        step_index: int,
        action_name: str,
        risk_reason: str,
        amount_usd: float,
        payload_data: dict[str, Any],
        worker_id: str,
        worker_pid: int,
        expected_fencing_token: int | None = None,
    ) -> ApprovalRequest:
        now = time.time()
        approval_id = f"apr-{uuid.uuid4().hex[:10]}"
        with self._connect(write=True) as conn:
            self._assert_fencing_token(conn, run_id, expected_fencing_token)
            cur = self._exec(
                conn,
                """
                INSERT INTO approval_requests (
                    approval_id, run_id, step_index, action_name, risk_reason,
                    amount_usd, payload_json, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(run_id, step_index) DO NOTHING
                """,
                (
                    approval_id,
                    run_id,
                    step_index,
                    action_name,
                    risk_reason,
                    amount_usd,
                    canonical_json(payload_data),
                    ApprovalStatus.PENDING.value,
                    now,
                ),
            )
            self._exec(
                conn,
                """
                UPDATE runs
                SET status = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
                WHERE run_id = ?
                """,
                (RunStatus.WAITING_APPROVAL.value, now, run_id),
            )
            self._exec(
                conn,
                "DELETE FROM worker_leases WHERE run_id = ? AND worker_id = ?",
                (run_id, worker_id),
            )
            if cur.rowcount == 1:
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type="APPROVAL_REQUESTED",
                    worker_pid=worker_pid,
                    step_index=step_index,
                    details={
                        "approval_id": approval_id,
                        "action_name": action_name,
                        "risk_reason": risk_reason,
                        "amount_usd": amount_usd,
                    },
                    now=now,
                )

        req = self.get_approval_for_step(run_id, step_index)
        assert req is not None
        return req

    def get_approval_for_step(self, run_id: str, step_index: int) -> ApprovalRequest | None:
        with self._connect(write=False) as conn:
            row = self._exec(
                conn,
                "SELECT * FROM approval_requests WHERE run_id = ? AND step_index = ?",
                (run_id, step_index),
            ).fetchone()
            return self._row_to_approval(row) if row else None

    def list_approvals(self, run_id: str) -> list[ApprovalRequest]:
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                "SELECT * FROM approval_requests WHERE run_id = ? ORDER BY step_index ASC",
                (run_id,),
            ).fetchall()
            return [self._row_to_approval(r) for r in rows]

    def decide_approval(
        self,
        *,
        run_id: str,
        decision: ApprovalStatus,
        decided_by: str,
        note: str,
    ) -> ApprovalRequest:
        if decision not in (ApprovalStatus.APPROVED, ApprovalStatus.REJECTED):
            raise ValueError(f"Unsupported approval decision: {decision}")
        now = time.time()
        with self._connect(write=True) as conn:
            row = self._exec(
                conn,
                """
                SELECT * FROM approval_requests
                WHERE run_id = ? AND status = ?
                ORDER BY step_index ASC LIMIT 1
                """,
                (run_id, ApprovalStatus.PENDING.value),
            ).fetchone()
            if not row:
                raise LookupError(f"No pending approval request found for run {run_id}")
            approval_id = str(row["approval_id"])
            step_index = int(row["step_index"])
            self._exec(
                conn,
                """
                UPDATE approval_requests
                SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
                WHERE approval_id = ?
                """,
                (decision.value, decided_by, note, now, approval_id),
            )
            # Re-queue as PENDING so a worker (or inline resume) executes the approved tool
            # or commits the REJECTED terminal step cleanly.
            self._exec(
                conn,
                "UPDATE runs SET status = ?, updated_at = ? WHERE run_id = ?",
                (RunStatus.PENDING.value, now, run_id),
            )
            self._insert_event_in_tx(
                conn,
                run_id=run_id,
                event_type="APPROVAL_DECIDED",
                step_index=step_index,
                details={
                    "approval_id": approval_id,
                    "decision": decision.value,
                    "decided_by": decided_by,
                    "note": note,
                },
                now=now,
            )

        updated = self.get_approval_for_step(run_id, step_index)
        assert updated is not None
        return updated

    def complete_run(
        self,
        *,
        run_id: str,
        status: RunStatus,
        output_data: dict[str, Any] | None,
        worker_id: str,
        worker_pid: int,
        error: str | None = None,
        expected_fencing_token: int | None = None,
    ) -> RunRecord:
        now = time.time()
        out_json = canonical_json(output_data) if output_data is not None else None
        with self._connect(write=True) as conn:
            self._assert_fencing_token(conn, run_id, expected_fencing_token)
            if status == RunStatus.FAILED:
                cur = self._exec(
                    conn,
                    """
                    UPDATE runs
                    SET status = ?, output_json = ?, lease_owner = NULL, lease_expires_at = NULL,
                        updated_at = ?, completed_at = ?, error = ?
                    WHERE run_id = ? AND status NOT IN (?, ?)
                    """,
                    (
                        status.value,
                        out_json,
                        now,
                        now,
                        error,
                        run_id,
                        RunStatus.COMPLETED.value,
                        RunStatus.REJECTED.value,
                    ),
                )
            else:
                cur = self._exec(
                    conn,
                    """
                    UPDATE runs
                    SET status = ?, output_json = ?, lease_owner = NULL, lease_expires_at = NULL,
                        updated_at = ?, completed_at = ?, error = ?
                    WHERE run_id = ?
                    """,
                    (status.value, out_json, now, now, error, run_id),
                )
            if expected_fencing_token is not None:
                self._exec(
                    conn,
                    "DELETE FROM worker_leases WHERE run_id = ? AND worker_id = ? AND fencing_token = ?",
                    (run_id, worker_id, expected_fencing_token),
                )
            else:
                self._exec(
                    conn,
                    "DELETE FROM worker_leases WHERE run_id = ? AND worker_id = ?",
                    (run_id, worker_id),
                )
            if cur.rowcount == 1:
                self._insert_event_in_tx(
                    conn,
                    run_id=run_id,
                    event_type=f"RUN_{status.value}",
                    worker_pid=worker_pid,
                    details={"status": status.value, "error": error},
                    now=now,
                )
        run = self.get_run(run_id)
        assert run is not None
        return run

    def list_events(self, run_id: str) -> list[RunEvent]:
        with self._connect(write=False) as conn:
            rows = self._exec(
                conn,
                "SELECT * FROM run_events WHERE run_id = ? ORDER BY event_id ASC",
                (run_id,),
            ).fetchall()
            return [
                RunEvent(
                    event_id=int(r["event_id"]),
                    run_id=r["run_id"],
                    event_type=r["event_type"],
                    worker_pid=int(r["worker_pid"]) if r["worker_pid"] is not None else None,
                    step_index=int(r["step_index"]) if r["step_index"] is not None else None,
                    details=json.loads(r["details_json"]),
                    created_at=float(r["created_at"]),
                )
                for r in rows
            ]

    @staticmethod
    def _row_to_run(r: Any) -> RunRecord:
        return RunRecord(
            run_id=r["run_id"],
            workflow_id=r["workflow_id"],
            workflow_type=r["workflow_type"],
            status=RunStatus(r["status"]),
            input_data=json.loads(r["input_json"]),
            output_data=json.loads(r["output_json"]) if r["output_json"] else None,
            current_step_index=int(r["current_step_index"]),
            lease_owner=r["lease_owner"],
            lease_expires_at=float(r["lease_expires_at"]) if r["lease_expires_at"] is not None else None,
            attempt_count=int(r["attempt_count"]),
            llm_tokens_in=int(r["llm_tokens_in"]),
            llm_tokens_out=int(r["llm_tokens_out"]),
            llm_cost_usd=float(r["llm_cost_usd"]),
            checkpoint_writes=int(r["checkpoint_writes"]),
            total_checkpoint_ms=float(r["total_checkpoint_ms"]),
            created_at=float(r["created_at"]),
            updated_at=float(r["updated_at"]),
            completed_at=float(r["completed_at"]) if r["completed_at"] is not None else None,
            error=r["error"],
        )

    @staticmethod
    def _row_to_step(r: Any) -> StepJournalEntry:
        return StepJournalEntry(
            id=int(r["id"]),
            run_id=r["run_id"],
            step_index=int(r["step_index"]),
            step_type=StepType(r["step_type"]),
            step_name=r["step_name"],
            status=StepStatus(r["status"]),
            input_data=json.loads(r["input_json"]),
            output_data=json.loads(r["output_json"]),
            idempotency_key=r["idempotency_key"],
            worker_id=r["worker_id"],
            worker_pid=int(r["worker_pid"]),
            llm_tokens_in=int(r["llm_tokens_in"]),
            llm_tokens_out=int(r["llm_tokens_out"]),
            llm_cost_usd=float(r["llm_cost_usd"]),
            latency_ms=float(r["latency_ms"]),
            checkpoint_ms=float(r["checkpoint_ms"]),
            idempotent_receipt_hit=bool(r["idempotent_receipt_hit"]),
            created_at=float(r["created_at"]),
        )

    @staticmethod
    def _row_to_effect(r: Any) -> IdempotentEffect:
        return IdempotentEffect(
            idempotency_key=r["idempotency_key"],
            run_id=r["run_id"],
            step_index=int(r["step_index"]),
            tool_name=r["tool_name"],
            args_hash=r["args_hash"],
            args_data=json.loads(r["args_json"]),
            receipt_data=json.loads(r["receipt_json"]),
            external_ref=r["external_ref"],
            executed_by_pid=int(r["executed_by_pid"]),
            created_at=float(r["created_at"]),
        )

    @staticmethod
    def _row_to_approval(r: Any) -> ApprovalRequest:
        return ApprovalRequest(
            approval_id=r["approval_id"],
            run_id=r["run_id"],
            step_index=int(r["step_index"]),
            action_name=r["action_name"],
            risk_reason=r["risk_reason"],
            amount_usd=float(r["amount_usd"]),
            payload_data=json.loads(r["payload_json"]),
            status=ApprovalStatus(r["status"]),
            decided_by=r["decided_by"],
            decision_note=r["decision_note"],
            created_at=float(r["created_at"]),
            decided_at=float(r["decided_at"]) if r["decided_at"] is not None else None,
        )
