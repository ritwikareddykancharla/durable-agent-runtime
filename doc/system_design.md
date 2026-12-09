# System Design — Durable Agent Runtime

## 1. Problem Statement

Multi-step operational agents execute non-trivial workflows combining LLM reasoning calls with irreversible external side effects (`issue_refund`, `reserve_inventory`, `update_ledger`, `suspend_account`, `send_customer_email`). In standard in-memory agent loops:

1. **Process crash loses all state:** An OOM kill, node preemption, or `SIGKILL` destroys the prompt history, execution plan, and partial tool receipts. Retrying from scratch re-pays LLM planning tokens and duplicates already-completed side effects.
2. **Tool-to-journal crash window:** Even with basic step checkpointing, crashing *after* the external side effect succeeds and *before* the checkpoint row commits causes naive retry loops to execute the payment/refund/inventory mutation a second time.
3. **Human approvals block worker processes:** Long-lived human approval pauses (`hours` or `days`) cannot sit inside a worker thread or process memory—workers restart, scale down, and get killed.

`durable-agent-runtime` solves all three failure classes using a pure-Python durable execution state machine backed by an append-only **PostgreSQL / SQLite WAL** relational store, deterministic **SHA-256 idempotency keys**, **fencing worker leases**, and **durable human approval checkpoints**—with zero agent frameworks (no LangChain, no LangGraph).

## 2. Architecture Overview

![Architecture](architecture.svg)

### Core Components

| Module | Responsibility |
|---|---|
| `src/durable_agent/store.py` | Dual-backend PostgreSQL (`psycopg`) & SQLite WAL (`synchronous=FULL`) state store with identical 7-table schema, fencing leases, and atomic step/effect commits. |
| `src/durable_agent/tools.py` | Deterministic `idempotency_key = sha256(run_id \| step_index \| tool_name \| canonical_args)` enforced via `UNIQUE(idempotency_key)` + `INSERT ... ON CONFLICT DO NOTHING`. |
| `src/durable_agent/approvals.py` | Policy evaluator (`issue_refund > $250`, `suspend_account`, `update_ledger > $1000`) and durable `WAITING_APPROVAL` -> `APPROVED` / `REJECTED` control-plane transitions. |
| `src/durable_agent/engine.py` | Deterministic replay loop (`DurableAgentEngine`) and control baseline (`InMemoryBaselineEngine`). |
| `src/durable_agent/worker.py` | Real OS child worker process (`python -m durable_agent.worker`) supporting single-run, daemon polling, and test-harness crash-barrier coordination. |
| `src/durable_agent/harness.py` | Real OS-process `SIGKILL` (`os.kill(pid, signal.SIGKILL)`) crash-injection & recovery harness verifying `-9` exit codes, PID transitions, and `0` duplicate external effects. |
| `src/durable_agent/api.py` | FastAPI control plane (`POST /runs`, `GET /runs/{id}`, `POST /runs/{id}/approve`, `POST /runs/{id}/reject`, `POST /demo/sigkill-replay`) + static Timeline Inspector UI. |

## 3. Relational State Store & WAL Durability

All durable state resides in five primary tables plus two audit tables, shared identically between PostgreSQL and SQLite:

- **`runs`**: Workflow metadata, lifecycle status (`PENDING`, `RUNNING`, `WAITING_APPROVAL`, `COMPLETED`, `REJECTED`, `FAILED`), `current_step_index`, token/cost accumulators, `checkpoint_writes`, and `total_checkpoint_ms`.
- **`step_journal`**: Append-only checkpoint log constrained by `UNIQUE(run_id, step_index)`. Every committed LLM plan, tool result, rejection, or summary is persisted atomically before advancing. On resume, committed indices are replayed verbatim (`STEP_REPLAYED`).
- **`idempotent_effects`**: Primary key `idempotency_key` (`TEXT PRIMARY KEY`). Captures the immutable receipt and external reference (`RES-*`, `REF-*`, `LDG-*`, `SUS-*`, `EML-*`) for every executed tool call.
- **`approval_requests`**: Constrained by `UNIQUE(run_id, step_index)`. Stores risk reason, dollar amount, reviewer identity, decision note, and timestamps.
- **`worker_leases`**: Tracks `worker_id`, `worker_pid`, `expires_at`, and monotonically increasing `fencing_token`.
- **`external_effect_ledger`** & **`run_events`**: Independent downstream effect log (proving exact physical execution counts across crashes) and chronological audit timeline (rendered by the Inspector UI).

### SQLite WAL vs. PostgreSQL

- **Local / CI default (SQLite WAL):** Every connection enables `PRAGMA journal_mode=WAL`, `PRAGMA synchronous=FULL`, `PRAGMA busy_timeout=10000`, and wraps writes in `BEGIN IMMEDIATE ... COMMIT`. Because writes sync to the WAL file before returning, a kernel `SIGKILL` immediately after commit preserves 100% of committed state across independent OS processes.
- **Production multi-node deployment (PostgreSQL 16+):** Setting `DATABASE_URL=postgresql://...` switches transparently to `psycopg` with identical table/constraint definitions (`BIGSERIAL PRIMARY KEY`, `%s` parameter translation, and `INSERT ... ON CONFLICT DO NOTHING`). `docker-compose.yml` ships a working `postgres:16` + API + daemon worker topology out of the box.

## 4. Closing the Tool-to-Journal Crash Window

The hardest crash window in durable execution occurs between executing an external side effect and recording the step in `step_journal`:

```text
Worker A (PID 41203)
  1. Computes idempotency_key = sha256(run_id | step_index | tool_name | canonical_args)
  2. Executes side effect + atomic INSERT INTO idempotent_effects ON CONFLICT DO NOTHING
     -> rowcount == 1 -> writes physical external effect (REF-8A3F...)
  3. <--- REAL os.kill(41203, signal.SIGKILL) BEFORE step_journal commit! --->

Worker B (PID 41289)
  4. Detects dead PID 41203 -> reclaims lease (fencing_token = 2)
  5. Replays Step 0 (LLM_PLAN) from step_journal -> 0 wasted LLM calls
  6. Sees Step 1 missing from step_journal -> re-attempts Step 1
  7. Computes exact same idempotency_key -> hits idempotent_effects cache!
     -> rowcount == 0 -> skips external side effect (0 duplicates!)
  8. Commits Step 1 to step_journal with idempotent_receipt_hit=True -> advances to Step 2
```

Because `canonical_args` normalizes required fields and sorts keys deterministically (`json.dumps(..., sort_keys=True, separators=(",", ":"))`), the restarted worker always derives the identical 64-hex SHA-256 key.

## 5. Human-in-the-Loop Approval State Machine

When `evaluate_approval_policy(tool_name, args)` flags a high-risk step (`issue_refund > $250`, `suspend_account`, or `update_ledger > $1000`):

1. Worker inserts a `PENDING` row into `approval_requests` (`ON CONFLICT(run_id, step_index) DO NOTHING`).
2. Worker sets `runs.status = WAITING_APPROVAL` and **deletes its row from `worker_leases`**, freeing the worker immediately.
3. Any number of worker kills or restarts can occur while waiting—all prior steps remain committed in `step_journal` and the approval remains durable in `approval_requests`.
4. Operator calls `POST /runs/{run_id}/approve` or `POST /runs/{run_id}/reject`:
   - `approve` updates `approval_requests.status = APPROVED` and transitions `runs.status = PENDING`, so any live worker picks up the run, replays committed steps, and executes the approved tool.
   - `reject` updates `approval_requests.status = REJECTED` and transitions `runs.status = PENDING`; the worker commits a `REJECTED` journal step, marks `runs.status = REJECTED`, and executes **zero** downstream side effects.

## 6. Trade-offs & Production Considerations

- **Deterministic replay assumes immutable step inputs:** Once Step 0 (`LLM_PLAN`) commits, replaying it guarantees the same planned tool list on resume. Schema changes to `ExecutionPlan` across code deployments should version `step_journal` payloads.
- **Same-host PID checks vs. multi-host leases:** On a single host (local/CI/single-VM), `os.kill(lease_pid, 0)` reclaims crashed worker leases in milliseconds without waiting for TTL expiry. Across multi-host Kubernetes pods sharing Postgres, lease reclamation relies on `expires_at <= now` with periodic worker heartbeats (e.g., 10s heartbeat, 30s TTL).
- **External APIs without native idempotency keys:** Our `idempotent_effects` table simulates a payment/warehouse gateway honoring `Idempotency-Key` headers atomically. In production against third-party APIs that support `Idempotency-Key` (Stripe, Adyen, AWS), pass our exact `idempotency_key` header so the remote system enforces deduplication even if a network timeout occurs mid-HTTP-response.
