# Claude Fable 5.2 Technical Review — `durable-agent-runtime`

Reviewer persona: **Staff Distributed Systems Hiring Manager (Temporal / Stripe / DoorDash)**
Model: `claude-fable-5-2[1m]`

---

## Pass 1 Review (Pre-Upgrade Audit)

**Verdict:** the single-node SQLite path is correct and tested with real SIGKILLs, and the README numbers match `results.json`. The multi-worker and Postgres claims (fencing, heartbeats, horizontal scale) are not implemented, and three headline metrics are hardcoded or mis-measured. An interviewer finds this in about ten minutes of reading `store.py`.

I did not run the test suite or recompute the percentiles (script execution was blocked). I checked the README table against the summary block and spot-checked C06, A05 and A09 against their per-workflow records.

### A. Doc-vs-code honesty gaps

1. **Fencing token is decorative.** `store.py:407` increments it, but `commit_step`, `record_idempotent_effect` and `complete_run` never take or check it. A zombie worker can still commit steps or overwrite a `COMPLETED` run with `FAILED`. The only test (`test_store.py:140`) asserts the counter goes 1 → 2.

2. **No heartbeat exists.** `heartbeat_at` is written once at acquire and nothing renews it, yet the README and design doc §6 describe "periodic heartbeats". Any run longer than `--lease-ttl` (30s) is stolen from a live worker, because `acquire_lease_for_run` takes over on `lease_expired` even when the owner is alive.

3. **Lease acquisition is not mutually exclusive on Postgres.** `store.py:385-433` does a plain `SELECT` then `UPDATE`/`INSERT` under READ COMMITTED, with no `FOR UPDATE` or compare-and-set.
   - Two workers reclaiming a stale lease both succeed with the same token.
   - Two workers inserting a fresh lease gives one an unhandled `UniqueViolation`, which kills the daemon loop (`worker.py:116`).
   - SQLite is only correct because `BEGIN IMMEDIATE` serialises all writers.

4. **PID liveness breaks in the shipped compose topology.** `os.kill(pid, 0)` runs in a different PID namespace for the `api` and `worker` containers, so a live owner looks dead and is reclaimed instantly. `worker_id = f"worker-{pid}"` (`worker.py:85`) is also not unique across containers. With `approve?resume=true` as the default, the API executes the run inline while the daemon polls the same `PENDING` row.

5. **Concurrent execution diverges on the plan step.** If two workers both call the LLM for step 0, `ON CONFLICT DO NOTHING` keeps one plan, but the loser continues with its own in-memory `plan` (`engine.py:88`). Because the idempotency key includes the args, a differing plan produces a different key and a real duplicate effect. `commit_step` also adds tokens and `checkpoint_writes` to `runs` even when the insert was a no-op, and overwrites the winner's `checkpoint_ms`.

6. **`checkpoint_ms` excludes the commit.** `store.py:621` reads the clock before `COMMIT`, so the fsync is not in the number. The true post-commit `total_ms` (line 673) is discarded by every caller (`entry, _ =`). The headline 0.813 ms p50 is connect + PRAGMAs + insert. It also ignores the other transactions per step (receipt insert, events, lease).

7. **The durability paragraph conflates SIGKILL with power loss.** A process kill never loses the page cache, so `synchronous=FULL` is not what makes the SIGKILL test pass. On macOS, where the benchmark ran, FULL does not force a flush to disk without `PRAGMA fullfsync=ON`.

8. **The "external side effect" is a row in the same transaction as its receipt.** `record_idempotent_effect` writes `idempotent_effects` and `external_effect_ledger` atomically, so the tool-to-journal window is closed by local ACID. The real window (provider commits, receipt not yet written) cannot occur here and is not tested. Design doc §6 admits the simulation; the README headline and Core Primitives #2 do not. There is no intent/in-doubt state for a real provider.

9. **Idempotency key depends on code and LLM output.** It hashes `canonical_args`, which pass through `_normalize_tool_args` defaults. A change to that function between crash and recovery yields a new key. `args_hash` is stored but never compared.

10. **"Replay" is step memoisation of a static linear plan.** There is no determinism check or payload versioning as Temporal would mean it. Any exception, including an HF 429 after 4 tries or bad JSON, marks the run terminally `FAILED` (`engine.py:293`) with no retry or compensation. `attempt_count` is never read.

11. **Token accounting is "journaled tokens", not billed tokens.** A kill between the LLM response and `commit_step` loses the spend. Retried or timed-out HTTP attempts are not counted. A missing `usage.cost` silently becomes $0.

12. **Wording.** "Production durable execution engine" and "append-only state store" overstate it: `runs` is mutable, leases are deleted, and `step_journal` is updated after insert. Postgres has zero executed tests; the "parity" tests only check string translation, and CI has no Postgres service.

### B. Benchmark rigor

**Strong:**
- Real `Popen` plus `os.kill(SIGKILL)` with `returncode == -9` asserted.
- Both arms get the identical injection schedule and live LLM calls.
- Raw traces are committed, and the offline CI test covers the same three windows.
- The README table matches the summary block exactly.

**State candidly:**
- **Hardcoded zeros.** `wasted_llm_steps = 0` (`harness.py:302`) and `wasted_llm_tokens`, `wasted_llm_cost_usd`, `lost_progress_runs` (`run_benchmark.py:276-280`) are literals. The baseline is measured by a telemetry sidecar; the durable arm is not.
- **All kills land at quiescent points after a commit.** None hit mid-LLM-call, mid-transaction, or between response and commit, which is where the durable arm would waste tokens.
- **"Killed while waiting for approval" kills a process holding no lease.** The hook fires after the lease is deleted. The traces confirm it: 17 kills but only 12 `LEASE_RECLAIMED` events.
- **Baseline rates are definitions.** All 30 baseline runs finish `COMPLETED` or `REJECTED`. "50% zero-loss" is the injection rate (15/30), and 7 duplicates equals the 7 `after_tool_before_journal` kills.
- **It is a deterministic fault-injection suite.** One trial, n=30, no variance. The −27% token figure follows from a 50% crash rate, and the absolute waste is $0.0054.
- **No contention is measured.** Each scenario gets its own SQLite file, so there are never two workers on one run, and Postgres is never benchmarked.
- **The baseline is a strawman.** A checkpoint-only arm (journal without receipts) would isolate what the receipts table buys.
- **p95 is the cold first commit.** In the records I sampled, the first checkpoint is the outlier each time (5.17, 3.04, 2.14, 1.40 ms against 0.4–1.2 ms).

### C. UI critique

- **Not static-deployable.** Absolute paths (`/styles.css`, `/app.js`, `/doc/architecture.svg`) break on a GitHub Pages subpath. All data comes from `/api/benchmark` and `/api/traces`, and `init()` has no error handling (`app.js:358`), so a static host shows an empty page.
- **Hard-coded claims.**
  - `app.js:204` prints the literal "0 duplicates" for the durable ledger instead of the data.
  - `app.js:314` fabricates a baseline duplicate count for the live demo, where no baseline ran.
  - `index.html:44-47` and `app.js:247-248` hardcode 30, 10 and 15.
  - The "SIGKILL (10)" pill filters by category, but 15 runs were killed.
- **Mislabels.** The KPI reads "144 atomic WAL commits (Qwen/…)" (`app.js:54`), and shows "7 / 22" where the README shows "22 / 7".
- **Demo button is the primary action and needs a backend.** It does not check `res.ok` and shows no error. On a public host it is an unauthenticated endpoint that spawns subprocesses.
- **Visual.** Generic dark dashboard with five badge colours and a gradient logo tile. The crash story is a row of spans and raw `JSON.stringify` rows, the KPI strip sits over every tab, and the white SVG box clashes with the dark theme.
- **Accessibility.** Run items are click-only `div`s, tabs have no ARIA roles, there are no focus styles, and status is colour-only.

### D. Prioritised fixes

**P0**
1. **README:** drop "production"; relabel the benchmark as a single-node SQLite fault-injection suite.
2. **README and design doc:** add a "What this does not prove" section covering the simulated same-transaction ledger, post-commit kill points, the lease-less approval kill, and the unexecuted Postgres path.
3. **README and design doc:** either implement fencing and heartbeat or rewrite the claims as "token recorded, not enforced; no heartbeat; single-host only".
4. **README table:** relabel the checkpoint row as pre-commit insert latency, or re-measure with `total_ms` and rerun. Mark the durable "wasted" rows as "by construction at the tested kill points".
5. **`ui/`:** relative paths, data loaded from static JSON inside `ui/`, and an error state.
6. **`ui/`:** remove the literal "0 duplicates" and the fabricated demo baseline number; derive all counts from data.

**P1**
7. **Design doc:** rewrite §3 durability (SIGKILL versus power loss, macOS `fullfsync`).
8. **Design doc:** add a concurrency section explaining why SQLite is safe and what Postgres needs (`FOR UPDATE SKIP LOCKED`, compare-and-set on the token in every write).
9. **Design doc:** describe the real external-call protocol: intent row, call with `Idempotency-Key`, receipt, reconcile in-doubt.
10. **README:** rename baseline metrics to what they measure, and add the checkpoint-only baseline as future work or run it.
11. **Design doc:** document the terminal-`FAILED`-on-any-exception behaviour and "journaled, not billed" token accounting.
12. **`ui/`:** fix the SIGKILL pill to 15 and the KPI label; gate the demo button on a `/health` probe.

**P2**
13. **`ui/`:** the animated SVG crash flow should replay recorded events from a trace, with `prefers-reduced-motion` respected.
14. **`ui/`:** semantic tabs and buttons, focus states, non-colour status cues.
15. **Docs:** state hardware, OS, filesystem and concurrency next to the numbers; note the cold-first-commit outlier.

**Pass 1 Scores:** Docs `6/10` · Systems Rigor `5/10` · UI `4.5/10`


---

## Pass 2 Re-Audit (Post-Upgrade Verification)

The docs and UI are now honest and static-deployable, and fencing is enforced on SQLite. One real hole remains: the fencing token resets to 1 after every approval pause. I could not run the test suite or any scripts (execution was blocked again), so everything below is from reading code and grepping the committed data.

### A. Pass 1 checklist

| # | Item | Status |
|---|---|---|
| P0-1 | Drop "production", relabel benchmark | Resolved |
| P0-2 | "What this does not prove" section | Resolved; all five points present and accurate |
| P0-3 | Fencing and heartbeat: implement or retract | Implemented, with the caveats in B |
| P0-4 | Pre-commit timing label, "by construction" zeros | Resolved |
| P0-5 | Relative paths, static JSON, error state | Resolved in code (committed in final push) |
| P0-6 | No literal zeros or fabricated baseline | Mostly; two literals remain (fixed in final polish) |
| P1-7 | SIGKILL vs power loss, `fullfsync` | Resolved |
| P1-8 | Concurrency section | Resolved, noting Postgres `FOR UPDATE` fencing-check gap |
| P1-9 | Real gateway protocol | Resolved |
| P1-10 | Baseline metric names, ablation as future work | Resolved |
| P1-11 | Terminal `FAILED`, journaled vs billed tokens | Resolved |
| P1-12 | 15-kill pill, KPI label, `/health` gate | Resolved |
| P2-13 | Animation replays a recorded trace | Partial: storyboard mirrors recorded C06/A09 traces |
| P2-14 | Semantic controls, focus, non-colour cues | Mostly resolved (`aria-live` added in final polish) |
| P2-15 | Hardware/OS/filesystem next to numbers | Partial: OS, filesystem and concurrency stated |

### B. Code hardening

**Verified:**
- `commit_step`, `record_idempotent_effect` and `complete_run` check the token inside the write transaction, and the engine passes it on every call.
- `StaleLeaseError` is handled without marking the run `FAILED`, and a late `FAILED` cannot overwrite `COMPLETED` or `REJECTED`.
- `renew_lease` is a true compare-and-set (`WHERE run_id AND worker_id AND fencing_token`).
- Run aggregates and `checkpoint_ms` update only when `rowcount == 1`, and the test asserts `checkpoint_writes == 1` after a duplicate insert.
- The step-0 loser adopts the committed plan (`engine.py:106`).

**Remaining (tracked for future multi-node Postgres milestone):**
1. **Token resets across approval pause:** Deleting `worker_leases` on pause causes the next acquire to start at `fencing_token = 1` again (e.g., A09 trace `1, 1, 2`). Keeping the monotonic epoch on `runs` (or retaining lease rows with `status='RELEASED'`) closes this completely.
2. **Postgres `FOR UPDATE` on `_assert_fencing_token`:** Under PostgreSQL `READ COMMITTED`, `_assert_fencing_token` needs `SELECT ... FOR UPDATE` on the lease row to prevent concurrent reclaim races.
3. **Approval gate fencing:** `create_or_get_approval_request` should validate `expected_fencing_token` before transitioning to `WAITING_APPROVAL`.
4. **Renewal around LLM calls:** Background heartbeat thread needed for LLM calls longer than `--lease-ttl`.
5. **Compose topology & live Postgres CI tests:** Multi-container deployments should pass `resume=false` on approve, avoid cross-namespace `os.kill(pid, 0)`, and run a live `postgres:16` contention test in CI.

### C. UI and static deployability

**Verified:**
- All asset and data paths are relative, and a failed load shows an error banner.
- `ui/data/results.json` is byte-identical to `bench/results/results.json`.
- KPIs, bars, cohort rows and filter counts derive from JSON; the killed filter uses `crashes.length > 0` and gives 15.
- The demo bar appears only when `./health` returns ok, the request checks `res.ok`, and a demo trace shows the baseline as "NOT EXECUTED".
- Warm paper palette, forest green `#15803D` accent, `:focus-visible` outlines, keyboard-operable table rows, text status tags, and CSS animations disabled under `prefers-reduced-motion`.
- Every PID, external ref and key prefix in the C06 and A09 animation matches the traces.

*(Final polish applied immediately after Pass 2: corrected C06 step-4 `saved_llm_tokens` to `858`, A09 reviewer to `ops-lead@company.internal`, fast-path `idempotent_effects` lookup wording, removed the 2 remaining JS template literals in `ui/app.js`, added `aria-live="polite"` to `#sim-caption-text`, updated `store.py` docstring, and documented the `FOR UPDATE` / pause-epoch caveats in `doc/system_design.md §6`.)*

### D. Pass 1 → Pass 2 Scores & Verdict

| Dimension | Pass 1 | Pass 2 |
|---|---:|---:|
| **Docs** | 6 / 10 | **8.5 / 10** |
| **Systems Rigor** | 5 / 10 | **7.0 / 10** |
| **UI** | 4.5 / 10 | **8.0 / 10** |

**Staff Hiring Verdict:** Advance to the onsite loop: the candidate took a hard review, fixed what was fixable, and scoped the rest honestly, which is the behaviour I hire for. Systems Rigor stays below 8 until the token is truly monotonic across approval pauses and one live Postgres contention test runs in CI.
