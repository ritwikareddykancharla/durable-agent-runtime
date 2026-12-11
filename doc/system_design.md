# System Design — Durable Agent Runtime

## 1. Problem Statement

Multi-step operational agents execute workflows combining LLM reasoning calls with irreversible external side effects (`issue_refund`, `reserve_inventory`, `update_ledger`, `suspend_account`, `send_customer_email`). In standard in-memory agent loops:

1. **Process crash loses all state:** An OOM kill, node preemption, or `SIGKILL` destroys the prompt history, execution plan, and partial tool receipts. Retrying from scratch re-pays LLM planning tokens and duplicates already-completed side effects.
2. **Tool-to-journal crash window:** Even with basic step checkpointing, crashing *after* an external side effect succeeds and *before* the checkpoint row commits causes naive retry loops to execute the payment, refund, or inventory mutation a second time.
3. **Human approvals block worker processes:** Long-lived human approval pauses (`hours` or `days`) cannot sit inside worker process memory—workers restart, scale down, and get killed.

`durable-agent-runtime` addresses all three failure classes using a pure-Python durable execution state machine backed by a relational **SQLite WAL** state store (with a **PostgreSQL** DDL/SQL adapter), deterministic **SHA-256 idempotency keys**, **fencing-token-checked worker leases**, and **durable human approval checkpoints**—with zero agent frameworks (no LangChain, no LangGraph).

## 2. Architecture Overview

![Architecture](architecture.svg)

### Core Components

| Module | Responsibility |
|---|---|
| `src/durable_agent/store.py` | SQLite WAL (`BEGIN IMMEDIATE`) state store + PostgreSQL (`psycopg`) SQL/DDL adapter with 7 tables, `fencing_token` CAS (`StaleLeaseError`), `renew_lease` heartbeat, and `ON CONFLICT DO NOTHING` guards. |
| `src/durable_agent/tools.py` | Deterministic `idempotency_key = sha256(run_id \| step_index \| tool_name \| canonical_args)` enforced via `PRIMARY KEY (idempotency_key)` + `INSERT ... ON CONFLICT DO NOTHING`. |
| `src/durable_agent/approvals.py` | Policy evaluator (`issue_refund > $250`, `suspend_account`, `update_ledger > $1000`) and durable `WAITING_APPROVAL` -> `APPROVED` / `REJECTED` control-plane transitions. |
| `src/durable_agent/engine.py` | Step-memoizing replay loop (`DurableAgentEngine`) with fencing-token enforcement + canonical plan adoption, and control baseline (`InMemoryBaselineEngine`). |
| `src/durable_agent/worker.py` | Real OS child worker process (`python -m durable_agent.worker`) supporting single-run, daemon polling, and test-harness crash-barrier coordination. |
| `src/durable_agent/harness.py` | Real OS-process `SIGKILL` (`os.kill(pid, signal.SIGKILL)`) crash-injection & recovery harness verifying `-9` exit codes, PID transitions, and `0` duplicate external effects. |
| `src/durable_agent/api.py` | FastAPI control plane (`POST /runs`, `GET /runs/{id}`, `POST /runs/{id}/approve`, `POST /runs/{id}/reject`, `POST /demo/sigkill-replay`) + static Timeline Inspector UI. |

## 3. Relational State Store, WAL Durability & Measurement Semantics

All durable state resides in five core tables plus two audit tables, sharing one schema translated between SQLite and PostgreSQL:

- **`runs`** *(mutable control table)*: Workflow metadata, lifecycle status (`PENDING`, `RUNNING`, `WAITING_APPROVAL`, `COMPLETED`, `REJECTED`, `FAILED`), `current_step_index`, journaled token/cost accumulators, `checkpoint_writes`, and `total_checkpoint_ms`.
- **`step_journal`** *(append-only step memoization log)*: Constrained by `UNIQUE(run_id, step_index)`. Every committed LLM plan, tool receipt, rejection, or summary is persisted before advancing. On resume, committed indices are replayed verbatim (`STEP_REPLAYED`). Duplicate inserts (`ON CONFLICT DO NOTHING`) are no-ops that do not overwrite `checkpoint_ms` or double-count `runs` aggregates.
- **`idempotent_effects`**: `PRIMARY KEY (idempotency_key)`. Captures the immutable receipt and external reference (`RES-*`, `REF-*`, `LDG-*`, `SUS-*`, `EML-*`) for every executed tool call.
- **`approval_requests`**: Constrained by `UNIQUE(run_id, step_index)`. Stores risk reason, dollar amount, reviewer identity, decision note, and timestamps.
- **`worker_leases`** *(mutable lease table)*: Tracks `worker_id`, `worker_pid`, `heartbeat_at`, `expires_at`, and monotonically increasing `fencing_token`. Deleted cleanly upon completion or entering `WAITING_APPROVAL`.
- **`external_effect_ledger`** & **`run_events`**: Simulated downstream effect log (proving physical execution counts across crashes) and chronological audit timeline.

### `SIGKILL` Survival vs. Power-Loss Durability

It is critical to separate **process crash (`SIGKILL`) durability** from **power-loss durability**:

- **Why `SIGKILL` recovery works:** A kernel `SIGKILL (-9)` terminates user-space process memory immediately, but the OS kernel preserves all committed writes already flushed to the OS page cache. Once SQLite `COMMIT` completes, a brand-new child process immediately observes every committed WAL frame.
- **Why `PRAGMA synchronous=FULL` is configured:** `synchronous=FULL` targets *host power-loss* durability, not `SIGKILL`. Note that on **macOS APFS** (where the 30-workflow benchmark ran), SQLite `synchronous=FULL` calls `fsync()` without `F_FULLFSYNC`; true physical-media power-loss durability on macOS requires `PRAGMA fullfsync=ON`.
- **What `checkpoint_ms` measures in `bench/results/results.json`:** The recorded `0.813 ms` p50 / `1.255 ms` mean / `3.794 ms` p95 values were sampled inside `commit_step` *before* `COMMIT` (covering SQLite connection open + PRAGMAs + `INSERT`/`UPDATE`, excluding final `fsync` flush). Additionally, `p95` (`3.794 ms`) reflects cold first-step commits per fresh SQLite file (~2–5 ms) compared to warm subsequent commits (~0.4–1.2 ms).

## 4. Closing the Tool-to-Journal Crash Window (Simulated vs. Real External Gateways)

### What the Harness Exercises Locally

```text
Worker A (PID 18996)
  1. Computes idempotency_key = sha256(run_id | step_index | tool_name | canonical_args)
  2. Atomically inserts idempotent_effects + simulated external_effect_ledger (ON CONFLICT DO NOTHING)
     -> rowcount == 1 -> writes external_ref (REF-...)
  3. <--- REAL os.kill(18996, signal.SIGKILL) BEFORE step_journal commit! --->

Worker B (PID 19003)
  4. Detects dead PID 18996 -> reclaims lease (fencing_token = 2)
  5. Replays Step 0 (LLM_PLAN) from step_journal -> 0 re-executed LLM calls
  6. Sees Step 1 missing from step_journal -> re-attempts Step 1
  7. Computes exact same idempotency_key -> hits idempotent_effects cache!
     -> skips external side effect (0 duplicates!)
  8. Commits Step 1 to step_journal with idempotent_receipt_hit=True -> advances to Step 2
```

Because `idempotent_effects` and the simulated `external_effect_ledger` share one local ACID transaction in `store.py:record_idempotent_effect`, this test proves recovery across the **tool-to-journal crash window** cleanly—but does **not** simulate a crash *between a remote HTTP gateway committing and the worker saving the receipt locally*.

### Required 4-Step Protocol for Real Third-Party Gateways (Stripe, Adyen, AWS)

Against a real remote HTTP API where local DB transactions cannot span the network boundary:

1. **Persist `INTENT` row before network I/O:** Commit `(idempotency_key, status='IN_FLIGHT', args_hash)` in `idempotent_effects` *before* making the outbound HTTP call.
2. **Send deterministic `Idempotency-Key` header:** Issue the remote HTTP mutation with `Idempotency-Key: <idempotency_key>` so the remote provider guarantees deduplication if the worker crashes after the provider commits and before the HTTP response arrives.
3. **Commit receipt (`COMMITTED`):** On HTTP 2xx, update `idempotent_effects` to `COMMITTED` with the provider's canonical receipt and advance `step_journal`.
4. **Reconcile `IN_DOUBT` rows on recovery:** If a new worker sees an `IN_FLIGHT` row on restart, it queries the provider's status endpoint (or safely retries with the exact same `Idempotency-Key` header) rather than generating a fresh key.

## 5. Human-in-the-Loop Approval State Machine

When `evaluate_approval_policy(tool_name, args)` flags a high-risk step (`issue_refund > $250`, `suspend_account`, or `update_ledger > $1000`):

1. Worker inserts a `PENDING` row into `approval_requests` (`ON CONFLICT(run_id, step_index) DO NOTHING`).
2. Worker sets `runs.status = WAITING_APPROVAL` and **deletes its row from `worker_leases`**, freeing the worker immediately.
3. Any worker crash while waiting (`while_waiting_approval`) kills a process that holds no active lease—all prior steps remain committed in `step_journal` and the approval remains durable in `approval_requests` (which is why the 17 durable kills in `results.json` produce 12 `LEASE_RECLAIMED` events).
4. Operator calls `POST /runs/{run_id}/approve` or `POST /runs/{run_id}/reject`:
   - `approve` updates `approval_requests.status = APPROVED` and transitions `runs.status = PENDING`, so any live worker acquires a fresh lease, replays committed steps, and executes the approved tool.
   - `reject` updates `approval_requests.status = REJECTED` and transitions `runs.status = PENDING`; the worker commits a `REJECTED` journal step, marks `runs.status = REJECTED`, and executes **zero** downstream side effects.

## 6. Concurrency, Fencing Tokens & Multi-Node PostgreSQL Hardening

### What Is Enforced Today (Single-Node SQLite WAL)

- **Serialized writer safety:** SQLite `BEGIN IMMEDIATE` serializes all write transactions on a single host, preventing split-brain lease reclamation.
- **Enforced fencing checks:** `store.py` verifies `expected_fencing_token` inside `BEGIN IMMEDIATE` for `commit_step`, `record_idempotent_effect`, `create_or_get_approval_request`, and `complete_run`, raising `StaleLeaseError` if a stalled worker attempts to write after another worker reclaimed the lease. `acquire_lease_for_run` floors new tokens at `max(1, attempt_count + 1)` so tokens remain strictly monotonic even after `WAITING_APPROVAL` deletes the lease row. `complete_run(..., status=FAILED)` also guards `WHERE status NOT IN ('COMPLETED', 'REJECTED')` so a late exception cannot corrupt a completed run.
- **Inter-step lease renewal:** `engine.py` calls `store.renew_lease(run_id, wid, lease.fencing_token)` before each tool step. (Note: a single synchronous LLM HTTP call exceeding `--lease-ttl` without an async background heartbeat thread can still expire the lease.)
- **Canonical plan adoption:** After `commit_step` on Step 0, `engine.py` reloads `plan = ExecutionPlan.model_validate(entry.output_data)` so any concurrent loser adopts the winner's committed plan instead of diverging.

### What Multi-Node PostgreSQL Requires Before Horizontal Production Scale

The current PostgreSQL adapter (`psycopg` via `DATABASE_URL`) is verified via DDL/SQL translation tests, not live multi-node contention benchmarks. Before running multiple concurrent worker pods against PostgreSQL under `READ COMMITTED`, four production changes are required:

1. **Row-locked atomic lease acquisition & fencing:** Replace the `SELECT` + `UPDATE`/`INSERT` sequence in `acquire_lease_for_run` with `SELECT ... FOR UPDATE SKIP LOCKED` on `runs` combined with an atomic `INSERT INTO worker_leases ... ON CONFLICT (run_id) DO UPDATE ... WHERE worker_leases.expires_at <= $now RETURNING fencing_token`, and lock the lease row with `SELECT ... FOR UPDATE` inside `_assert_fencing_token` (also checking `worker_id`) to close the read-then-write race under Postgres `READ COMMITTED`.
2. **Disable cross-container `os.kill(pid, 0)`:** In Docker Compose or Kubernetes, `api` and `worker` run in separate PID namespaces—`os.kill(prev_pid, 0)` will falsely treat a live remote worker's PID as dead. Multi-node workers must rely strictly on `expires_at <= now` with a background heartbeat thread, and use globally unique `worker_id`s (e.g., `hostname + uuid4`) rather than `worker-{pid}`.
3. **Avoid inline API resume when daemons poll:** When external worker daemons are active, call `POST /runs/{id}/approve?resume=false` so the API only mutates state and lets the worker pool claim `PENDING` runs exclusively.
4. **Live Postgres contention tests in CI:** Add a `postgres:16` CI service running concurrent multi-worker claim/fencing race tests.

## 7. Operational Trade-offs & Known Failure Semantics

- **Step memoization vs. Temporal-style deterministic replay:** Replaying Step 0 (`LLM_PLAN`) from `step_journal` memoizes a static linear plan. Because `idempotency_key` hashes `_normalize_tool_args(canonical_args)`, changing default normalization rules across deployments while runs are paused can alter derived keys; production upgrades should version `step_journal` / `ExecutionPlan` schemas and compare stored `args_hash` on resume.
- **Terminal `FAILED` on unhandled exceptions:** Any unhandled exception inside `DurableAgentEngine.execute_run` (e.g., malformed LLM JSON or exhausted HF Router 429 retries) currently transitions `runs.status = FAILED` immediately rather than scheduling exponential-backoff run retries or compensating prior steps (`attempt_count` is tracked for observability, not retry budgets).
- **Journaled tokens vs. billed tokens:** `runs.llm_tokens_in`, `llm_tokens_out`, and `llm_cost_usd` accumulate only on committed `step_journal` rows. A crash between an LLM provider returning tokens and `commit_step` committing—or a retried HTTP 429/timeout—is billed by the provider without appearing in `step_journal`, and providers omitting `usage.cost` default to `$0.00`.
- **Single-node fault-injection scope:** The recorded 30-workflow benchmark (`bench/results/results.json`) ran 1 trial (n=30) with isolated per-workflow SQLite files and deterministic post-commit crash barriers; a checkpoint-only ablation arm (journal without idempotent receipts) is left as future evaluation work.
