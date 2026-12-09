# API & Worker CLI Specification

## HTTP Control Plane (`src/durable_agent/api.py`)

Base URL: `http://localhost:8000`

### `GET /health`

Returns runtime liveness, active database backend (`sqlite` or `postgres`), and configured LLM mode (`offline` or `hf`).

```json
{
  "status": "ok",
  "backend": "sqlite",
  "llm_mode": "offline"
}
```

### `POST /runs?execute=false`

Enqueues a new durable workflow run. Set `execute=true` to run inline; omit or set `false` when external OS worker daemons poll the database.

**Request Body:**
```json
{
  "workflow": {
    "workflow_id": "OPS-101",
    "category": "approval",
    "workflow_type": "refund",
    "order_id": "ORD-9001",
    "customer_id": "CUST-501",
    "account_id": "ACC-HV-01",
    "amount_usd": 480.0,
    "reason": "Damaged monitor panel",
    "instructions": "Issue refund, update ledger, and send customer email."
  }
}
```

**Response (`200 OK`):** Full run detail object (`run`, `lease`, `step_journal`, `idempotent_effects`, `approval_requests`, `external_effect_ledger`, `events`).

### `GET /runs?limit=100`

Lists recent runs ordered by `created_at DESC`.

### `GET /runs/{run_id}`

Returns the complete durable execution state and chronological audit timeline for `run_id`, or `404 Not Found`.

### `POST /runs/{run_id}/approve?resume=true`

Approves the pending high-risk step for a `WAITING_APPROVAL` run and re-queues (or immediately resumes when `resume=true`) execution from the exact checkpoint.

**Request Body:**
```json
{
  "decided_by": "ops-lead@company.internal",
  "note": "Verified photos and carrier claim."
}
```

Returns `409 Conflict` if no `PENDING` approval exists for `run_id`.

### `POST /runs/{run_id}/reject?resume=true`

Rejects the pending high-risk step, commits a terminal `REJECTED` journal step, transitions `runs.status = REJECTED`, and prevents all downstream tool side effects.

### `POST /demo/sigkill-replay?crash_point=after_tool_before_journal`

Triggers a real offline OS subprocess (`subprocess.Popen`) execution with a real kernel `SIGKILL` (`os.kill(pid, signal.SIGKILL)`, exit code `-9`) at `after_plan`, `after_tool_before_journal`, or `while_waiting_approval`, spawns a brand-new OS worker PID to recover, and returns the resulting run timeline.

### Benchmark & UI Asset Endpoints

- `GET /api/benchmark` — returns `bench/results/results.json`
- `GET /api/traces` — returns all 30 live crash-recovery traces from `bench/results/live_crash_traces.jsonl`
- `GET /doc/architecture.svg` — returns the rendered Excalidraw architecture SVG
- `GET /` — serves the static Durable Run & Crash-Recovery Timeline Inspector UI

---

## OS Worker CLI (`python -m durable_agent.worker`)

```bash
# Poll continuously against PostgreSQL or SQLite WAL
uv run python -m durable_agent.worker \
  --dsn postgresql://durable:durable@localhost:5432/durable_agent \
  --llm-mode hf \
  --daemon

# Execute a single run ID
uv run python -m durable_agent.worker \
  --dsn sqlite:///durable_agent.db \
  --llm-mode offline \
  --run-id run-abc123
```

| Flag | Default | Description |
|---|---|---|
| `--dsn` | `$DATABASE_URL` or `sqlite:///durable_agent.db` | PostgreSQL or SQLite WAL connection string |
| `--runner` | `durable` | `durable` or `baseline` (for benchmark comparison) |
| `--llm-mode` | `offline` | `offline` (deterministic stub) or `hf` (HF Inference Router) |
| `--model` | `Qwen/Qwen2.5-72B-Instruct` | HF Router model identifier |
| `--run-id` | `None` | Execute a specific run ID and exit |
| `--daemon` | `false` | Poll continuously for `PENDING` or orphaned `RUNNING` runs |
| `--lease-ttl` | `30.0` | Worker lease TTL in seconds |
| `--crash-point` | `none` | Harness-only barrier: `after_plan`, `after_tool_before_journal`, `while_waiting_approval` |
| `--crash-signal-file` | `None` | Harness-only signal file written immediately before blocking for real `SIGKILL` |
