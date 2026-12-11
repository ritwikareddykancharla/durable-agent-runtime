"use strict";

let benchmarkData = null;
let traces = [];
let activeTableFilter = "all";
let currentZoom = 1.0;

// Walkthrough simulation state
let simScenarioKey = "c06_durable";
let simStepIdx = 0;
let simTimer = null;
const prefersReducedMotion =
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtTime(epochSec) {
  if (!epochSec) return "—";
  const d = new Date(epochSec * 1000);
  return d.toISOString().replace("T", " ").slice(0, 23) + "Z";
}

function showLoadError(msg) {
  const el = document.getElementById("load-error");
  if (!el) return;
  el.textContent = msg;
  el.style.display = "block";
}

/* =========================================================================
 * THEME TOGGLE
 * ========================================================================= */
function toggleTheme() {
  const html = document.documentElement;
  const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
  html.setAttribute("data-theme", next);
  const btn = document.getElementById("theme-toggle");
  if (btn) {
    btn.textContent = next === "dark" ? "Light Mode" : "Dark Mode";
    btn.setAttribute("aria-pressed", String(next === "dark"));
  }
}

/* =========================================================================
 * §02 TAB SWITCHING & SYSTEM DIAGRAM ZOOM
 * ========================================================================= */
function switchArchTab(tab) {
  const isFlow = tab === "flow";
  const tabFlow = document.getElementById("tab-flow");
  const tabExcal = document.getElementById("tab-excal");
  const panelFlow = document.getElementById("panel-flow");
  const panelExcal = document.getElementById("panel-excal");
  const zoomControls = document.getElementById("excal-zoom-controls");

  tabFlow.classList.toggle("active", isFlow);
  tabFlow.setAttribute("aria-selected", String(isFlow));
  tabExcal.classList.toggle("active", !isFlow);
  tabExcal.setAttribute("aria-selected", String(!isFlow));

  panelFlow.hidden = !isFlow;
  panelExcal.hidden = isFlow;
  zoomControls.style.display = isFlow ? "none" : "flex";

  if (!isFlow) {
    pauseSim();
  }
}

function zoomDiagram(delta, reset) {
  currentZoom = reset ? 1.0 : Math.min(2.0, Math.max(0.6, +(currentZoom + delta).toFixed(2)));
  const img = document.getElementById("diagram-img");
  const pct = document.getElementById("zoom-pct");
  if (img) img.style.transform = `scale(${currentZoom})`;
  if (pct) pct.textContent = `${Math.round(currentZoom * 100)}%`;
}

/* =========================================================================
 * §02 STEP-BY-STEP SIGKILL WALKTHROUGH SCENARIOS
 * ========================================================================= */
const SIM_SCENARIOS = {
  c06_durable: {
    title: "SCENARIO C06 · DURABLE RUNTIME · SIGKILL AFTER TOOL EFFECT, BEFORE JOURNAL COMMIT",
    steps: [
      {
        badge: "1 · CLAIM LEASE",
        badgeCls: "",
        caption: "Worker PID 18996 claims workflow C06 (ORD-5006, $229.00 refund) inside a SQLite BEGIN IMMEDIATE transaction and receives fencing_token = 1 with a 30 s TTL.",
        footer: "STEP 1/9 · PID 18996 acquires lease (fencing_token=1, expires_at=now+30s)",
        w1: { header: "#0F172A", title: "WORKER PID 18996 (TOKEN 1)", l1: "Status: RUNNING", l2: "Acquired lease (ttl=30s)", l3: "Holds fencing_token=1 in RAM", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "LEASE OWNER (TOKEN 1)", rectStroke: "#15803D" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "No shared memory with PID 18996", l3: "Will read only from SQLite WAL", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "SPAWNED ONLY AFTER EXIT", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON PID 18996" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=18996 · token=1 · expires_at=now+30s", j1: "[0] LLM_PLAN: not committed", j2: "[1] issue_refund: —   [2..4]: —", idem: "empty (no tool receipts yet)", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 0", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Idle — no HTTP request sent yet" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— no rows written —", r2: "", r3: "", bg: "#F1EDE4", color: "#475569", status: "NO SIDE EFFECTS WRITTEN" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "1. Atomic Lease Claim",
          proc: "Worker PID 18996 · store.py:acquire_lease_for_run()",
          sql: "BEGIN IMMEDIATE;\nINSERT INTO worker_leases (run_id, worker_id, worker_pid, ..., expires_at, fencing_token)\nVALUES ('durable-C06', 'worker-18996', 18996, ..., now+30, 1);\nUPDATE runs SET status='RUNNING', attempt_count=attempt_count+1 WHERE run_id='durable-C06';\nCOMMIT;",
          disk: "worker_leases holds (pid=18996, fencing_token=1, expires_at=now+30s). runs.status is RUNNING and attempt_count is 1. step_journal is still empty.",
          why: "SQLite BEGIN IMMEDIATE serializes writers so only one worker can claim the run. The worker keeps fencing_token=1 in memory and passes it to subsequent fenced writes.",
          crash: "If SIGKILL lands now, no LLM call or side effect has occurred. A replacement worker checks os.kill(18996, 0), reclaims the lease with token 2, and starts at Step 0.",
        },
      },
      {
        badge: "2 · PLAN IN FLIGHT",
        badgeCls: "amber",
        caption: "PID 18996 sends the HTTP request directly to Qwen 2.5 72B to generate the structured ExecutionPlan (refund, ledger update, email). No SQL writes occur while waiting on the model.",
        footer: "STEP 2/9 · PID 18996 awaits LLM HTTP response (no step_journal[0] row on disk yet)",
        w1: { header: "#1E293B", title: "WORKER PID 18996 (TOKEN 1)", l1: "Status: CALLING LLM API", l2: "POST /v1/chat/completions", l3: "Awaiting structured plan JSON", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "HTTP CALL IN FLIGHT", rectStroke: "#D97706" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "No shared memory with Worker 1", l3: "Will read only from SQLite WAL", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "SPAWNED ONLY AFTER EXIT", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON PID 18996" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=18996 · token=1 · expires_at=now+30s", j1: "[0] LLM_PLAN: in flight (not on disk)", j2: "[1] issue_refund: —   [2..4]: —", idem: "empty (no tool receipts yet)", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (in flight)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Called directly by PID 18996" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— no rows written —", r2: "", r3: "", bg: "#F1EDE4", color: "#475569", status: "NO SIDE EFFECTS WRITTEN" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 1, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "2. Step 0 LLM Call In Flight",
          proc: "Worker PID 18996 · engine.py:execute_run() → llm.plan_workflow()",
          sql: "-- No SQL executed during the HTTP request.\n-- Worker calls external LLM endpoint directly over HTTPS.",
          disk: "Unchanged from Step 1: only worker_leases (token=1) and runs (RUNNING) exist. Nothing from the LLM response is persisted yet.",
          why: "The database never calls the model; the worker holds the HTTP socket and waits for the structured JSON plan. Note also that renew_lease() does not run on a background thread during this HTTP call.",
          crash: "If SIGKILL hits before the response commits, those in-flight tokens are lost and the next worker must re-plan. That is safe because zero side effects have run yet.",
        },
      },
      {
        badge: "3 · COMMIT STEP 0",
        badgeCls: "",
        caption: "PID 18996 verifies fencing_token = 1 inside BEGIN IMMEDIATE and commits Step 0 (858 tokens, 3 planned actions) to step_journal with ON CONFLICT(run_id, step_index) DO NOTHING.",
        footer: "STEP 3/9 · step_journal[0] committed to SQLite WAL (858 tokens saved on disk)",
        w1: { header: "#0F172A", title: "WORKER PID 18996 (TOKEN 1)", l1: "Status: STEP 0 COMMITTED", l2: "Plan: refund -> ledger -> email", l3: "Proceeding to Step 1 tool call", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "JOURNAL[0] COMMITTED", rectStroke: "#15803D" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "No shared memory with Worker 1", l3: "Will read only from SQLite WAL", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "SPAWNED ONLY AFTER EXIT", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON PID 18996" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=18996 · token=1 · expires_at=now+30s", j1: "[0] LLM_PLAN: COMMITTED (pid=18996, 858 tok)", j2: "[1] issue_refund: pending...", idem: "empty (awaiting Step 1 tool)", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (858 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Plan persisted in step_journal[0]" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— awaiting Step 1 —", r2: "", r3: "", bg: "#F1EDE4", color: "#475569", status: "NO SIDE EFFECTS WRITTEN" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "3. Persist Step 0 Plan to step_journal",
          proc: "Worker PID 18996 · store.py:commit_step(step_index=0)",
          sql: "BEGIN IMMEDIATE;\nSELECT fencing_token FROM worker_leases WHERE run_id='durable-C06'; -- must == 1\nINSERT INTO step_journal (run_id, step_index, step_type, output_json, ...)\nVALUES ('durable-C06', 0, 'LLM_PLAN', '<plan JSON>', ...)\nON CONFLICT(run_id, step_index) DO NOTHING;\nCOMMIT;",
          disk: "step_journal[0] now stores the full ExecutionPlan JSON (including exact tool arguments and LLM-written reason strings), plus token counts (567 in + 291 out = 858).",
          why: "Reloading the committed row in engine.py guarantees that every future worker uses the identical plan and therefore hashes identical canonical JSON arguments for Step 1.",
          crash: "If SIGKILL lands after COMMIT, the 858 planning tokens are never paid again; the replacement worker replays step_journal[0] directly from disk.",
        },
      },
      {
        badge: "4 · TOOL EXEC (WINDOW)",
        badgeCls: "teal",
        caption: "PID 18996 renews its lease, computes key 780ac8cabfec09…, misses the fast-path SELECT, and commits idempotent_effects + external_effect_ledger REF-780AC8CABFEC ($229) in one SQLite TX—before step_journal[1] is written.",
        footer: "STEP 4/9 · REF-780AC8CABFEC ($229) written in same SQLite TX · step_journal[1] NOT yet committed",
        w1: { header: "#0F766E", title: "WORKER PID 18996 (TOKEN 1)", l1: "Status: TOOL-TO-JOURNAL WINDOW", l2: "renew_lease(token=1) -> True", l3: "Wrote REF-780AC8CABFEC ($229)", badgeBg: "#CCFBF1", badgeColor: "#0F766E", badge: "PRE-JOURNAL BARRIER", rectStroke: "#0F766E" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "No shared memory with Worker 1", l3: "Will read only from SQLite WAL", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "SPAWNED ONLY AFTER EXIT", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON BARRIER" },
        bolts: [false, false],
        store: { header: "#0F766E", lease: "pid=18996 · token=1 · renewed (+30s)", j1: "[0] LLM_PLAN: COMMITTED (pid=18996)", j2: "[1] issue_refund: NOT COMMITTED YET", idem: "key=780ac8cabfec09… -> REF-780AC8CABFEC", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (858 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Idle during tool execution" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   worker_pid=18996 (same SQLite TX)", r3: "", bg: "#CCFBF1", color: "#0F766E", status: "1 REFUND WRITTEN · RECEIPT STORED" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 1, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "4. Side Effect Lands Before Step 1 Journal Commit",
          proc: "Worker PID 18996 · tools.py:execute() → store.py:record_idempotent_effect()",
          sql: "UPDATE worker_leases SET heartbeat_at=now, expires_at=now+30\n  WHERE run_id='durable-C06' AND worker_id='worker-18996' AND fencing_token=1;\n-- key = sha256('durable-C06|1|issue_refund|' + canonical_json(args))\nBEGIN IMMEDIATE;\nSELECT fencing_token FROM worker_leases WHERE run_id='durable-C06'; -- must == 1\nINSERT INTO idempotent_effects (...) VALUES ('780ac8ca...', ...) ON CONFLICT DO NOTHING;\n-- cur.rowcount == 1 -> same transaction inserts ledger row:\nINSERT INTO external_effect_ledger (..., external_ref) VALUES (..., 'REF-780AC8CABFEC');\nCOMMIT;",
          disk: "idempotent_effects and external_effect_ledger both contain REF-780AC8CABFEC ($229.00, executed_by_pid=18996). Crucially, step_journal still has only row 0—row 1 has NOT been written yet.",
          why: "Because the receipt row and the simulated ledger row commit in one SQLite transaction, both exist or neither does. The external reference suffix uses the first 12 hex characters of the deterministic key.",
          crash: "This is the tool-to-journal crash window: the refund already exists while step_journal[1] is missing. Without idempotent_effects, a retry would issue a second $229 refund.",
        },
      },
      {
        badge: "5 · SIGKILL (-9)",
        badgeCls: "kill",
        caption: "PID 18996 hits the after_tool_before_journal barrier, writes its signal file, and blocks; the test harness delivers os.kill(18996, signal.SIGKILL) (returncode = -9). Process memory vanishes immediately.",
        footer: "STEP 5/9 · os.kill(18996, SIGKILL) -> exit -9 · 3 committed transactions survive in WAL",
        w1: { header: "#DC2626", title: "WORKER PID 18996 (EXITED -9)", l1: "Status: TERMINATED (exit -9)", l2: "No finally block or rollback ran", l3: "Lease row still names PID 18996", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "TERMINATED BY SIGKILL (-9)", rectStroke: "#DC2626" },
        w2: { opacity: 0.45, header: "#475569", title: "WORKER PID 19003 (SPAWNING)", l1: "Status: HARNESS SPAWN", l2: "Fresh Python process starting", l3: "Empty heap; opens SQLite WAL", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "HARNESS SPAWNING PID 19003", rectStroke: "#D97706" },
        harnessCue: { opacity: 1, text: "HARNESS: -9 -> SPAWN PID 19003" },
        bolts: [true, false],
        store: { header: "#15803D", lease: "pid=18996 (DEAD) · token=1 · orphaned", j1: "[0] LLM_PLAN: SURVIVED IN WAL", j2: "[1] issue_refund: ABSENT (killed)", idem: "key=780ac8cabfec09… SURVIVED IN WAL", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (858 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "No retry call needed" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   written by dead PID 18996", r3: "", bg: "#FEF3C7", color: "#B45309", status: "CRASH WINDOW: RECEIPT PRESERVED" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "5. Uncatchable Process Termination",
          proc: "Test Harness · harness.py → os.kill(18996, signal.SIGKILL)",
          sql: "# worker.py:_make_crash_hook() writes barrier signal file and sleeps\n# harness.py sends real OS signal:\nos.kill(18996, signal.SIGKILL)\nproc.wait()  # -> returncode == -9",
          disk: "Three committed transactions remain intact in the SQLite WAL and OS page cache: (1) worker_leases(pid=18996, token=1), (2) step_journal[0], and (3) idempotent_effects + external_effect_ledger for REF-780AC8CABFEC.",
          why: "SIGKILL cannot be caught or ignored. Any uncommitted WAL frames from an open transaction are simply ignored on next open, while already-committed WAL frames survive intact.",
          crash: "Even if the replacement process (PID 19003) were killed immediately on startup, the three committed WAL transactions remain untouched and recoverable by the next worker.",
        },
      },
      {
        badge: "6 · RECLAIM LEASE",
        badgeCls: "",
        caption: "PID 19003 reads worker_leases, calls os.kill(18996, 0) which raises ProcessLookupError, and reclaims the lease with fencing_token = 2 without waiting out the 30 s TTL.",
        footer: "STEP 6/9 · LEASE_RECLAIMED (PID 18996 -> 19003, fencing_token=2)",
        w1: { header: "#64748B", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "os.kill(18996, 0) -> ESRCH", l3: "Token 1 superseded by token 2", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "TOKEN 1 SUPERSEDED", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19003 (TOKEN 2)", l1: "Status: LEASE RECLAIMED", l2: "Detected dead PID 18996 locally", l3: "Now holds fencing_token=2", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "LEASE OWNER (TOKEN 2)", rectStroke: "#15803D" },
        harnessCue: { opacity: 0.2, text: "HARNESS SPAWNED PID 19003" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=19003 · token=2 · expires_at=now+30s", j1: "[0] LLM_PLAN: COMMITTED (pid=18996)", j2: "[1] issue_refund: ABSENT", idem: "key=780ac8cabfec09… -> REF-780AC8CABFEC", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (858 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Idle during lease reclaim" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   still 1 physical refund row", r3: "", bg: "#DCFCE7", color: "#166534", status: "1 REFUND ROW ON DISK" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "6. Local PID Liveness Check & Monotonic Token Bump",
          proc: "Worker PID 19003 · store.py:acquire_lease_for_run()",
          sql: "BEGIN IMMEDIATE;\nSELECT * FROM worker_leases WHERE run_id='durable-C06'; -- pid=18996, token=1\n-- Python: os.kill(18996, 0) -> raises ProcessLookupError (owner_dead = True)\nUPDATE worker_leases SET worker_id='worker-19003', worker_pid=19003,\n       expires_at=now+30, fencing_token=2 WHERE run_id='durable-C06';\nCOMMIT;",
          disk: "worker_leases now records pid=19003 and fencing_token=2. run_events logs LEASE_RECLAIMED. runs.attempt_count increments to 2.",
          why: "os.kill(pid, 0) sends no signal—it asks the local kernel whether PID 18996 exists (same host/PID namespace only). Had PID 18996 been stalled rather than killed, its next fenced write would compare token 1 != 2 and roll back with StaleLeaseError.",
          crash: "If PID 19003 is killed right here, a third worker reclaims token 3 and still finds step_journal[0] and the cached receipt untouched.",
        },
      },
      {
        badge: "7 · REPLAY STEP 0",
        badgeCls: "",
        caption: "PID 19003 loads step_journal, sees row 0 is COMMITTED, and deserializes output_json directly into ExecutionPlan—a memoized read that skips the LLM and saves 858 committed tokens.",
        footer: "STEP 7/9 · STEP_REPLAYED[0] loaded from SQLite WAL (0 LLM calls, 858 tokens saved)",
        w1: { header: "#64748B", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "Committed Step 0 plan", l3: "Token 1 superseded", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "DEAD", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19003 (TOKEN 2)", l1: "Status: REPLAYED STEP 0", l2: "Loaded ExecutionPlan from disk", l3: "Moving to missing Step 1", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "REPLAYED STEP 0 (0 TOK)", rectStroke: "#15803D" },
        harnessCue: { opacity: 0.15, text: "HARNESS WAITING ON PID 19003" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=19003 · token=2 · ACTIVE", j1: "[0] LLM_PLAN: READ BY PID 19003", j2: "[1] issue_refund: missing -> will run", idem: "key=780ac8cabfec09… -> REF-780AC8CABFEC", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (858 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Bypassed — Step 0 read from WAL" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   awaiting Step 1 key lookup", r3: "", bg: "#DCFCE7", color: "#166534", status: "STEP 0 REPLAYED · 0 WASTED TOK" },
        arrows: { w1Store: 0, w2Store: 0, replay: 1, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "7. Memoized Step 0 Replay (Why the Next Step Gets the Same Key)",
          proc: "Worker PID 19003 · engine.py:execute_run()",
          sql: "SELECT * FROM step_journal WHERE run_id='durable-C06' ORDER BY step_index ASC;\n-- Row 0 status == 'COMMITTED' -> ExecutionPlan.model_validate(journal[0].output_data)\nINSERT INTO run_events (..., event_type='STEP_REPLAYED', details='{\"saved_llm_tokens\":858}');",
          disk: "Only a STEP_REPLAYED audit event is added to run_events. step_journal[0] is read-only.",
          why: "Replay here is a memoized read of output_json, not deterministic workflow re-execution. Reloading the exact Step 0 plan preserves every LLM-generated argument string (such as reason) so Step 1 hashes to the exact same idempotency key.",
          crash: "Killing PID 19003 here has zero cost: Step 0 remains committed on disk and the next worker reads the same row.",
        },
      },
      {
        badge: "8 · RECEIPT HIT",
        badgeCls: "teal",
        caption: "Row 1 is absent from step_journal, so PID 19003 retries Step 1. Replaying the same plan yields key 780ac8cabfec09…; the fast-path SELECT hits idempotent_effects, skips the ledger insert, and commits step_journal[1].",
        footer: "STEP 8/9 · IDEMPOTENT_RECEIPT_HIT -> REF-780AC8CABFEC reused · step_journal[1] committed",
        w1: { header: "#64748B", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "Original writer of REF-780AC8…", l3: "Token 1 superseded", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "DEAD", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#0F766E", title: "WORKER PID 19003 (TOKEN 2)", l1: "Status: CACHED RECEIPT HIT", l2: "Key 780ac8cabfec09… matched", l3: "Committed step_journal[1] (hit=1)", badgeBg: "#CCFBF1", badgeColor: "#0F766E", badge: "DUPLICATE REFUND PREVENTED", rectStroke: "#0F766E" },
        harnessCue: { opacity: 0.15, text: "HARNESS WAITING ON PID 19003" },
        bolts: [false, false],
        store: { header: "#0F766E", lease: "pid=19003 · token=2 · renewed (+30s)", j1: "[0] LLM_PLAN: COMMITTED (pid=18996)", j2: "[1] issue_refund: COMMITTED (pid=19003, hit=1)", idem: "SELECT HIT: 780ac8cabfec09… -> REF-780AC8CABFEC", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (858 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Zero duplicate model calls" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   no second ledger insert executed", r3: "", bg: "#CCFBF1", color: "#0F766E", status: "DUPLICATE $229 REFUND BLOCKED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 1, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "8. Fast-Path Receipt Hit Closes the Crash Window",
          proc: "Worker PID 19003 · tools.py:execute() → store.py:commit_step(step_index=1)",
          sql: "SELECT * FROM idempotent_effects WHERE idempotency_key='780ac8cabfec09...';\n-- Found row from PID 18996 -> returns cached receipt REF-780AC8CABFEC (no ledger write)\nBEGIN IMMEDIATE;\nSELECT fencing_token FROM worker_leases WHERE run_id='durable-C06'; -- == 2\nINSERT INTO step_journal (..., step_index, idempotent_receipt_hit) VALUES (..., 1, 1)\n  ON CONFLICT(run_id, step_index) DO NOTHING;\nCOMMIT;",
          disk: "step_journal[1] is now committed by PID 19003 with idempotent_receipt_hit=1 and key 780ac8cabfec09…. external_effect_ledger still has exactly one $229.00 refund row.",
          why: "Sequential recovery hits this fast-path SELECT before attempting any INSERT. The PRIMARY KEY constraint with its ON CONFLICT DO NOTHING clause acts as the backstop if two live workers race simultaneously.",
          crash: "Once step_journal[1] commits, any subsequent restart replays row 1 directly from step_journal without even consulting idempotent_effects.",
        },
      },
      {
        badge: "9 · COMPLETED",
        badgeCls: "",
        caption: "PID 19003 executes Step 2 (update_ledger), Step 3 (send_customer_email), and Step 4 (LLM summary), then calls complete_run() with fencing_token = 2 to mark C06 COMPLETED and delete its lease.",
        footer: "STEP 9/9 · C06 COMPLETED · 5 journal rows · 3 ledger rows · 0 duplicates · 0 wasted LLM calls",
        w1: { header: "#64748B", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "Committed Step 0 + refund receipt", l3: "Exited at barrier", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "PRIOR WORKER", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19003 (COMPLETED)", l1: "Status: COMPLETED", l2: "Committed steps 1..4", l3: "Deleted lease row (token=2)", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "RUN COMPLETED · 0 DUPLICATES", rectStroke: "#15803D" },
        harnessCue: { opacity: 0.15, text: "RUN REACHED TERMINAL STATE" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "deleted (runs.status = COMPLETED)", j1: "[0] PLAN · [1] REFUND(hit) · [2] LEDGER", j2: "[3] EMAIL · [4] SUMMARY — 5 rows", idem: "3 deterministic receipts persisted", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 2 (Plan + Summary)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Step 4 summary called by PID 19003" },
        ledger: { count: "Ledger Rows: 3 · Duplicates: 0", r1: "1. issue_refund   REF-780AC8CABFEC  $229", r2: "2. update_ledger  LDG-D527A2C6696B  $229", r3: "3. send_email     EML-09EC14991B21  $0", bg: "#DCFCE7", color: "#166534", status: "COMPLETED · 3 EXACT EFFECTS" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, w1Llm: 0, w2Llm: 1, ledger: 1, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "9. Remaining Steps & Fenced Completion",
          proc: "Worker PID 19003 · engine.py:execute_run() → store.py:complete_run()",
          sql: "BEGIN IMMEDIATE;\nSELECT fencing_token FROM worker_leases WHERE run_id='durable-C06'; -- must == 2\nUPDATE runs SET status='COMPLETED', lease_owner=NULL, completed_at=now WHERE run_id='durable-C06';\nDELETE FROM worker_leases WHERE run_id='durable-C06' AND worker_id='worker-19003' AND fencing_token=2;\nCOMMIT;",
          disk: "runs.status is COMPLETED, worker_leases is empty, step_journal has 5 committed rows (0..4), and external_effect_ledger has 3 distinct rows with 0 duplicates.",
          why: "Both the journal and the effect ledger reconcile across two independent OS processes (PID 18996 and PID 19003) using only relational state.",
          crash: "The run is terminal. Even if a stale worker retries after this point, acquire_lease_for_run() returns None for COMPLETED, REJECTED, and FAILED runs.",
        },
      },
    ],
  },

  a09_double: {
    title: "SCENARIO A09 · DOUBLE SIGKILL · APPROVAL PAUSE ($775 REFUND) + POST-TOOL CRASH",
    steps: [
      {
        badge: "1 · PLAN COMMITTED",
        badgeCls: "",
        caption: "Worker PID 19222 acquires fencing_token = 1 for A09 (ORD-6009, $775.00 refund), calls Qwen 2.5 72B, and commits Step 0 (867 tokens) to step_journal.",
        footer: "STEP 1/9 · PID 19222 commits Step 0 plan (867 tokens) to step_journal",
        w1: { header: "#0F172A", title: "WORKER PID 19222 (TOKEN 1)", l1: "Status: STEP 0 COMMITTED", l2: "Plan: $775 refund -> ledger -> email", l3: "Evaluating approval policy for Step 1", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "LEASE OWNER (TOKEN 1)", rectStroke: "#15803D" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "Will be spawned after approval", l3: "Reads only from SQLite WAL", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "NOT SPAWNED", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON PID 19222" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=19222 · token=1 · expires_at=now+30s", j1: "[0] LLM_PLAN: COMMITTED (pid=19222, 867 tok)", j2: "[1] issue_refund: checking policy...", idem: "empty (0 side effects)", apr: "none yet" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Plan persisted in step_journal[0]" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— 0 effects before approval —", r2: "", r3: "", bg: "#F1EDE4", color: "#475569", status: "NO SIDE EFFECTS WRITTEN" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, w1Llm: 1, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "1. Claim Lease & Persist Plan",
          proc: "Worker PID 19222 · store.py:acquire_lease_for_run() → commit_step(0)",
          sql: "INSERT INTO worker_leases (run_id, worker_pid, fencing_token, expires_at) VALUES ('durable-A09', 19222, 1, now+30);\nINSERT INTO step_journal (run_id, step_index, step_type, output_json, ...) VALUES ('durable-A09', 0, 'LLM_PLAN', ..., ...);",
          disk: "worker_leases names PID 19222 (token 1). step_journal[0] stores the plan and 867 tokens. Zero external effects exist.",
          why: "Persisting Step 0 before checking the approval gate ensures the plan survives however long the human decision takes—and survives worker crashes during that wait.",
          crash: "If killed now, a replacement worker reclaims token 2 and reads step_journal[0] without paying 867 tokens again.",
        },
      },
      {
        badge: "2 · APPROVAL GATE",
        badgeCls: "amber",
        caption: "$775.00 exceeds the $250 refund threshold. In one fenced SQLite transaction, PID 19222 inserts a PENDING row into approval_requests, sets runs.status = 'WAITING_APPROVAL', and deletes its worker_leases row.",
        footer: "STEP 2/9 · approval_requests=PENDING · runs.status=WAITING_APPROVAL · worker lease deleted",
        w1: { header: "#D97706", title: "WORKER PID 19222 (PAUSED)", l1: "Status: LEASE RELEASED", l2: "$775.00 > $250.00 policy threshold", l3: "At while_waiting_approval barrier", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "LEASE DELETED · NO WORKER BLOCKED", rectStroke: "#D97706" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "Cannot claim WAITING_APPROVAL", l3: "Waits for approve_run() -> PENDING", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "NOT SPAWNED", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON BARRIER" },
        bolts: [false, false],
        store: { header: "#D97706", lease: "deleted (0 workers locked while waiting)", j1: "[0] LLM_PLAN: COMMITTED (pid=19222)", j2: "[1] issue_refund: gated (no journal row)", idem: "empty (0 side effects)", apr: "PENDING · apr-73a22501c2 ($775.00)" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Plan saved before pause" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— 0 effects before approval —", r2: "", r3: "", bg: "#FEF3C7", color: "#B45309", status: "GATED · ZERO UNAPPROVED WRITES" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "2. Durable Pause & Atomic Lease Release",
          proc: "Worker PID 19222 · approvals.py:evaluate_approval_policy() → store.py:create_or_get_approval_request()",
          sql: "BEGIN IMMEDIATE;\nSELECT fencing_token FROM worker_leases WHERE run_id='durable-A09'; -- must == 1\nINSERT INTO approval_requests (approval_id, run_id, step_index, status, amount_usd)\n  VALUES ('apr-73a22501c2', 'durable-A09', 1, 'PENDING', 775.0) ON CONFLICT DO NOTHING;\nUPDATE runs SET status='WAITING_APPROVAL', lease_owner=NULL WHERE run_id='durable-A09';\nDELETE FROM worker_leases WHERE run_id='durable-A09' AND worker_id='worker-19222';\nCOMMIT;",
          disk: "approval_requests holds PENDING row apr-73a22501c2. runs.status is WAITING_APPROVAL. worker_leases is empty. step_journal still has only row 0.",
          why: "Deleting the lease row avoids tying up a worker process or sending heartbeats for hours while waiting on a decision. acquire_lease_for_run() explicitly returns None for WAITING_APPROVAL runs.",
          crash: "Because the pause state is committed and the lease is already deleted, killing PID 19222 leaves zero orphaned locks and zero lost work.",
        },
      },
      {
        badge: "3 · 1ST SIGKILL (-9)",
        badgeCls: "kill",
        caption: "In normal operation PID 19222 would return after releasing the lease; the harness holds it at while_waiting_approval and terminates it with SIGKILL (-9). Both step_journal[0] and the PENDING approval row persist on disk.",
        footer: "STEP 3/9 · 1st SIGKILL (-9) terminates PID 19222 · step_journal[0] and PENDING approval remain on disk",
        w1: { header: "#DC2626", title: "WORKER PID 19222 (EXITED -9)", l1: "Status: TERMINATED (exit -9)", l2: "Held no lease at kill time", l3: "No uncommitted state lost", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "KILLED AT APPROVAL BARRIER", rectStroke: "#DC2626" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "Run is still WAITING_APPROVAL", l3: "Awaiting decision write", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "WAITING FOR DECISION", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.85, text: "HARNESS: 1ST -9 ON PID 19222" },
        bolts: [true, false],
        store: { header: "#D97706", lease: "none (released before kill)", j1: "[0] LLM_PLAN: SURVIVED IN WAL", j2: "[1] issue_refund: gated (no journal row)", idem: "empty (0 side effects)", apr: "PENDING · apr-73a22501c2 (persisted)" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Baseline lost its plan at this kill" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— 0 effects before approval —", r2: "", r3: "", bg: "#FEF3C7", color: "#B45309", status: "PENDING APPROVAL PERSISTED" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "3. First Process Kill During Approval Wait",
          proc: "Test Harness · harness.py → os.kill(19222, signal.SIGKILL)",
          sql: "-- PID 19222 held at while_waiting_approval barrier\nos.kill(19222, signal.SIGKILL)\nproc.wait()  # -> returncode == -9",
          disk: "No database rows change. step_journal[0] (867 tokens) and approval_requests (PENDING) remain committed in SQLite WAL.",
          why: "This contrasts directly with the in-memory baseline, which holds the approval wait in process memory and loses its Step 0 plan on this exact termination.",
          crash: "PID 19222 held no lease and no uncommitted rows, so even repeated worker restarts during WAITING_APPROVAL cannot corrupt state or trigger premature execution.",
        },
      },
      {
        badge: "4 · APPROVED",
        badgeCls: "",
        caption: "The benchmark harness calls approve_run() directly (or POST /runs/{id}/approve via FastAPI), updating approval_requests to APPROVED and flipping runs.status back to PENDING. No worker runs yet.",
        footer: "STEP 4/9 · approve_run() commits APPROVED + re-queues runs.status=PENDING (no worker running)",
        w1: { header: "#64748B", title: "WORKER PID 19222 (DEAD -9)", l1: "Status: DEAD (Kill #1)", l2: "Committed Step 0 + approval gate", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "DEAD", rectStroke: "#64748B" },
        w2: { opacity: 0.45, header: "#475569", title: "WORKER PID 19229 (READY)", l1: "Status: READY TO SPAWN", l2: "Run is now claimable (PENDING)", l3: "No worker touched DB yet", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "RUN RE-QUEUED PENDING", rectStroke: "#15803D" },
        harnessCue: { opacity: 0.85, text: "approve_run() -> SPAWN PID 19229" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "none (run is PENDING)", j1: "[0] LLM_PLAN: COMMITTED (pid=19222)", j2: "[1] issue_refund: no journal row yet", idem: "empty (0 side effects)", apr: "APPROVED · ops-lead@company.internal" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "No worker active during decision" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— awaiting worker resume —", r2: "", r3: "", bg: "#DCFCE7", color: "#166534", status: "APPROVED · READY FOR WORKER" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "4. Control Plane Records Decision & Re-Queues Run",
          proc: "Control Plane / Harness · store.py:decide_approval()",
          sql: "BEGIN IMMEDIATE;\nUPDATE approval_requests\n  SET status='APPROVED', decided_by='ops-lead@company.internal', decided_at=now\n  WHERE approval_id='apr-73a22501c2';\nUPDATE runs SET status='PENDING', updated_at=now WHERE run_id='durable-A09';\nCOMMIT;",
          disk: "approval_requests is updated in place to APPROVED (no step_journal[1] row exists yet). runs.status returns to PENDING so any worker can claim it.",
          why: "Decoupling the approval decision from the worker process means approvals work identically whether decided 5 milliseconds or 5 days after the original worker exited.",
          crash: "Because the approval update and status transition commit atomically, a crash before a worker claims the run leaves it safely claimable as PENDING with the decision intact.",
        },
      },
      {
        badge: "5 · WORKER 2 CLAIMS",
        badgeCls: "",
        caption: "The harness spawns PID 19229. Because the pause deleted the lease row, acquire_lease_for_run() inserts a fresh worker_leases row and increments runs.attempt_count.",
        footer: "STEP 5/9 · PID 19229 claims PENDING run via acquire_lease_for_run()",
        w1: { header: "#64748B", title: "WORKER PID 19222 (DEAD -9)", l1: "Status: DEAD (Kill #1)", l2: "Committed Step 0 plan", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "DEAD", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19229 (CLAIMED)", l1: "Status: RUNNING", l2: "Inserted fresh worker_leases row", l3: "About to read step_journal", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "ACTIVE WORKER (PID 19229)", rectStroke: "#15803D" },
        harnessCue: { opacity: 0.2, text: "HARNESS SPAWNED PID 19229" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "pid=19229 · expires_at=now+30s", j1: "[0] LLM_PLAN: COMMITTED (pid=19222)", j2: "[1] issue_refund: no journal row yet", idem: "empty (0 side effects)", apr: "APPROVED · ops-lead@company.internal" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "No LLM call on resume" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— awaiting Step 1 —", r2: "", r3: "", bg: "#DCFCE7", color: "#166534", status: "LEASE CLAIMED BY PID 19229" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "5. Second Worker Claims Re-Queued Run",
          proc: "Worker PID 19229 · store.py:acquire_lease_for_run()",
          sql: "BEGIN IMMEDIATE;\n-- No worker_leases row exists (deleted at Step 2 pause)\n-- fencing_token = max(1, attempt_count + 1) -> monotonic across pauses\nINSERT INTO worker_leases (run_id, worker_pid, fencing_token, expires_at) VALUES (...);\nUPDATE runs SET status='RUNNING', attempt_count=attempt_count+1 WHERE run_id='durable-A09';\nCOMMIT;",
          disk: "worker_leases now names PID 19229 and runs.status is RUNNING. Flooring the token on runs.attempt_count keeps tokens strictly increasing even after a pause deletes the lease row.",
          why: "Strictly monotonic tokens across lease deletions ensure a stalled pre-pause worker holding token 1 is always fenced out with StaleLeaseError.",
          crash: "If PID 19229 dies before Step 1 runs, the next worker reclaims the lease and sees the exact same APPROVED row and committed Step 0 plan.",
        },
      },
      {
        badge: "6 · REPLAY + $775 REFUND",
        badgeCls: "teal",
        caption: "PID 19229 replays Step 0 from step_journal (saving 867 tokens), reads APPROVED from approval_requests, renews its lease, and commits idempotent_effects + REF-69C7E9BDC90E ($775) in one SQLite TX.",
        footer: "STEP 6/9 · STEP_REPLAYED[0] (867 tok saved) · REF-69C7E9BDC90E ($775) written · step_journal[1] absent",
        w1: { header: "#64748B", title: "WORKER PID 19222 (DEAD -9)", l1: "Status: DEAD (Kill #1)", l2: "Committed Step 0 plan", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "DEAD", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#0F766E", title: "WORKER PID 19229 (IN WINDOW)", l1: "Status: TOOL-TO-JOURNAL WINDOW", l2: "Replayed Step 0 + read APPROVED", l3: "Wrote REF-69C7E9BDC90E ($775)", badgeBg: "#CCFBF1", badgeColor: "#0F766E", badge: "PRE-JOURNAL BARRIER", rectStroke: "#0F766E" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON 2ND BARRIER" },
        bolts: [false, false],
        store: { header: "#0F766E", lease: "pid=19229 · renewed (+30s)", j1: "[0] LLM_PLAN: REPLAYED (867 tok saved)", j2: "[1] issue_refund: NOT COMMITTED YET", idem: "key=69c7e9bdc90eae… -> REF-69C7E9BDC90E", apr: "APPROVED · ops-lead@company.internal" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Step 0 replayed from WAL" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-69C7E9BDC90E  $775", r2: "   worker_pid=19229 (same SQLite TX)", r3: "", bg: "#CCFBF1", color: "#0F766E", status: "$775 REFUND WRITTEN · RECEIPT STORED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 1, w1Llm: 0, w2Llm: 0, ledger: 1, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "6. Replay Plan, Verify Approval & Commit $775 Effect",
          proc: "Worker PID 19229 · engine.py:execute_run() → store.py:record_idempotent_effect()",
          sql: "SELECT * FROM step_journal WHERE run_id='durable-A09'; -- replays row 0\nSELECT * FROM approval_requests WHERE run_id='durable-A09' AND step_index=1; -- APPROVED\nBEGIN IMMEDIATE;\nINSERT INTO idempotent_effects (...) VALUES ('69c7e9bd...', ...) ON CONFLICT DO NOTHING;\nINSERT INTO external_effect_ledger (..., external_ref, amount_usd) VALUES (..., 'REF-69C7E9BDC90E', 775.0);\nCOMMIT;",
          disk: "idempotent_effects and external_effect_ledger contain REF-69C7E9BDC90E ($775.00). step_journal[1] is NOT yet written.",
          why: "Because the approval row is persisted in approval_requests, PID 19229 proceeds directly to execute the approved refund without re-prompting.",
          crash: "PID 19229 now enters the exact same post-tool, pre-journal crash window as C06—except with $775.00 already posted.",
        },
      },
      {
        badge: "7 · 2ND SIGKILL (-9)",
        badgeCls: "kill",
        caption: "The harness delivers a second SIGKILL (-9) to PID 19229 at after_tool_before_journal. PID 19229 dies with exit -9, leaving its lease orphaned and step_journal[1] uncommitted.",
        footer: "STEP 7/9 · 2nd SIGKILL (-9) kills PID 19229 · $775 receipt REF-69C7E9BDC90E preserved in WAL",
        w1: { header: "#64748B", title: "WORKER PID 19222 (DEAD -9)", l1: "Status: DEAD (Kill #1)", l2: "Committed Step 0 plan", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "KILL #1", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#DC2626", title: "WORKER PID 19229 (EXITED -9)", l1: "Status: TERMINATED (Kill #2, -9)", l2: "Wrote $775 REF-69C7E9BDC90E", l3: "Died before step_journal[1]", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "2ND SIGKILL (-9) IN WINDOW", rectStroke: "#DC2626" },
        harnessCue: { opacity: 1, text: "HARNESS: 2ND -9 -> SPAWN 19230" },
        bolts: [false, true],
        store: { header: "#0F766E", lease: "pid=19229 (DEAD) · orphaned", j1: "[0] LLM_PLAN: SURVIVED IN WAL", j2: "[1] issue_refund: ABSENT (Kill #2)", idem: "key=69c7e9bdc90eae… SURVIVED IN WAL", apr: "APPROVED · ops-lead@company.internal" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Still 0 wasted LLM calls after 2 kills" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-69C7E9BDC90E  $775", r2: "   written by dead PID 19229", r3: "", bg: "#FEF3C7", color: "#B45309", status: "$775 ON LEDGER · RECEIPT ON DISK" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "7. Second SIGKILL Inside the Post-Tool Window",
          proc: "Test Harness · harness.py → os.kill(19229, signal.SIGKILL)",
          sql: "os.kill(19229, signal.SIGKILL)\nproc.wait()  # -> returncode == -9\n# Harness spawns 3rd independent process: PID 19230",
          disk: "worker_leases still points to dead PID 19229. step_journal[0], approval_requests (APPROVED), and idempotent_effects (REF-69C7E9BDC90E) all survive in SQLite WAL.",
          why: "Two consecutive worker processes have now died on the same workflow, yet every durable invariant holds on disk.",
          crash: "Even if a third worker died before writing step_journal[1], the cached receipt and APPROVED row remain intact until a worker completes the journal write.",
        },
      },
      {
        badge: "8 · PID 19230 RECOVERS",
        badgeCls: "teal",
        caption: "PID 19230 detects dead PID 19229 via os.kill(19229, 0), reclaims the lease (token advances), replays Step 0 a second time, sees APPROVED without re-pausing, hits REF-69C7E9BDC90E in idempotent_effects, and commits step_journal[1].",
        footer: "STEP 8/9 · PID 19230 reclaims lease · 2nd replay of Step 0 · cached receipt hit blocks 2nd $775 refund",
        w1: { header: "#64748B", title: "PIDS 19222 & 19229 (DEAD -9)", l1: "Two prior workers terminated (-9)", l2: "Step 0 + $775 receipt preserved", l3: "Both prior leases superseded", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "2 PRIOR WORKERS DEAD", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#0F766E", title: "WORKER PID 19230 (RECOVERED)", l1: "Status: RECEIPT HIT -> JOURNAL[1]", l2: "os.kill(19229, 0) -> ESRCH", l3: "Reused REF-69C7E9BDC90E ($775)", badgeBg: "#CCFBF1", badgeColor: "#0F766E", badge: "0 DUPLICATE $775 REFUNDS", rectStroke: "#0F766E" },
        harnessCue: { opacity: 0.2, text: "HARNESS SPAWNED PID 19230" },
        bolts: [false, false],
        store: { header: "#0F766E", lease: "pid=19230 · reclaimed (higher token)", j1: "[0] LLM_PLAN: REPLAYED (2nd time)", j2: "[1] issue_refund: COMMITTED (pid=19230, hit=1)", idem: "SELECT HIT: 69c7e9bdc90eae… -> REF-69C7E9BDC90E", apr: "APPROVED · not re-prompted" },
        llm: { calls: "LLM Calls Executed: 1 (867 tok)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Baseline wasted 1,751 tok across 2 retries" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  REF-69C7E9BDC90E  $775", r2: "   no second $775 refund executed", r3: "", bg: "#CCFBF1", color: "#0F766E", status: "DUPLICATE $775 REFUND BLOCKED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 1, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "8. Third Worker Reclaims Lease, Replays Plan & Hits Receipt",
          proc: "Worker PID 19230 · store.py:acquire_lease_for_run() → tools.py:execute() → commit_step(1)",
          sql: "-- os.kill(19229, 0) raises ProcessLookupError -> UPDATE worker_leases SET worker_pid=19230, fencing_token=...\nSELECT * FROM step_journal WHERE run_id='durable-A09'; -- replays row 0 again\nSELECT * FROM approval_requests WHERE run_id='durable-A09' AND step_index=1; -- still APPROVED\nSELECT * FROM idempotent_effects WHERE idempotency_key='69c7e9bdc90eae...'; -- cached receipt hit\nINSERT INTO step_journal (..., step_index, idempotent_receipt_hit) VALUES (..., 1, 1);",
          disk: "worker_leases points to PID 19230 with an incremented token. step_journal[1] commits with idempotent_receipt_hit=1. external_effect_ledger still holds a single $775.00 refund.",
          why: "All four mechanisms interlock here: lease reclaim detects dead PID 19229, step_journal[0] supplies identical args, approval_requests avoids re-pausing, and idempotent_effects returns PID 19229's receipt.",
          crash: "Step 1 is now committed in step_journal; even a third termination would skip Step 1 completely via journal replay.",
        },
      },
      {
        badge: "9 · COMPLETED",
        badgeCls: "",
        caption: "PID 19230 commits Step 2 (update_ledger), Step 3 (send_customer_email), and Step 4 (LLM summary), then deletes its lease and marks A09 COMPLETED with 3 exact effects and 0 duplicates.",
        footer: "STEP 9/9 · A09 COMPLETED across 3 PIDs (19222 -> 19229 -> 19230) · 2 replays · 1 receipt hit · 0 duplicates",
        w1: { header: "#64748B", title: "PIDS 19222 & 19229 (DEAD -9)", l1: "2 prior workers terminated (-9)", l2: "Zero lost committed steps", l3: "Zero duplicate side effects", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "2 PRIOR WORKERS DEAD", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19230 (COMPLETED)", l1: "Status: COMPLETED", l2: "Committed ledger, email, summary", l3: "Deleted lease on completion", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "RUN COMPLETED · 0 DUPLICATES", rectStroke: "#15803D" },
        harnessCue: { opacity: 0.15, text: "RUN REACHED TERMINAL STATE" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "deleted (runs.status = COMPLETED)", j1: "[0] PLAN(2x replay) · [1] REFUND(hit)", j2: "[2] LEDGER · [3] EMAIL · [4] SUMMARY", idem: "3 deterministic receipts persisted", apr: "APPROVED · ops-lead@company.internal" },
        llm: { calls: "LLM Calls Executed: 2 (Plan + Summary)", wasted: "Wasted Calls: 0 (Base: 2 / 1,751 tok)", wastedColor: "#15803D", note: "Step 4 summary called by PID 19230" },
        ledger: { count: "Ledger Rows: 3 · Duplicates: 0", r1: "1. issue_refund   REF-69C7E9BDC90E  $775", r2: "2. update_ledger  LDG-4409D5B4CA2B  $775", r3: "3. send_email     EML-C13B4BF42F5C  $0", bg: "#DCFCE7", color: "#166534", status: "COMPLETED · 3 EXACT EFFECTS" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, w1Llm: 0, w2Llm: 1, ledger: 1, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "9. Terminal Completion Across Three OS Processes",
          proc: "Worker PID 19230 · engine.py:execute_run() → store.py:complete_run()",
          sql: "BEGIN IMMEDIATE;\n-- Fencing check verifies PID 19230's token matches worker_leases\nUPDATE runs SET status='COMPLETED', lease_owner=NULL, completed_at=now WHERE run_id='durable-A09';\nDELETE FROM worker_leases WHERE run_id='durable-A09' AND worker_id='worker-19230' AND fencing_token=?;\nCOMMIT;",
          disk: "runs.status is COMPLETED, worker_leases is empty, step_journal has 5 rows, approval_requests records the decision, and external_effect_ledger has 3 exact rows ($775 refund issued once).",
          why: "Across two SIGKILL terminations and an approval pause, total LLM calls stayed at 2 (Plan + Summary) instead of the baseline's 4.",
          crash: "The run is terminal; any late or duplicate claim returns None from acquire_lease_for_run().",
        },
      },
    ],
  },

  c06_baseline: {
    title: "BASELINE NON-DURABLE RUNNER (C06) · IN-MEMORY CRASH -> DUPLICATE $229 REFUND",
    steps: [
      {
        badge: "1 · PLAN IN HEAP",
        badgeCls: "amber",
        caption: "Baseline worker PID 18974 calls Qwen 2.5 72B (872 tokens) and stores the plan solely in Python heap memory. No step_journal or worker_leases tables are used.",
        footer: "STEP 1/4 · Baseline PID 18974 holds Step 0 plan (872 tokens) only in process RAM",
        w1: { header: "#D97706", title: "BASELINE PID 18974 (RAM ONLY)", l1: "Status: RUNNING (NO JOURNAL)", l2: "Plan stored only in Python heap", l3: "No lease or fencing token", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "IN-MEMORY ONLY", rectStroke: "#D97706" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "Will have zero prior state", l3: "Must restart from Step 0", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "BLIND RETRY ON EXIT", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON PID 18974" },
        bolts: [false, false],
        store: { header: "#64748B", lease: "UNUSED (baseline has no leases)", j1: "step_journal: UNUSED (RAM only)", j2: "All state lives in PID 18974 heap", idem: "idempotent_effects: UNUSED", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (872 tok)", wasted: "Wasted LLM Calls: 0 (so far)", wastedColor: "#B45309", note: "Called directly by PID 18974" },
        ledger: { count: "Ledger Rows: 0 · Duplicates: 0", r1: "— awaiting Step 1 —", r2: "", r3: "", bg: "#F1EDE4", color: "#475569", status: "NO SIDE EFFECTS WRITTEN" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 1, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "1. LLM Plan Stored Only in Process Heap",
          proc: "Baseline PID 18974 · engine.py:InMemoryBaselineEngine.execute_once()",
          sql: "-- No database writes for leases or step_journal.\nplan_res = self.llm.plan_workflow(workflow)  # 872 tokens kept in local variable `plan`",
          disk: "Nothing is committed to SQLite for the plan. Only a telemetry JSON sidecar records token metrics for benchmark accounting.",
          why: "This mirrors a standard Python agent loop where local variables hold the plan and step cursor.",
          crash: "Any process termination discards the 872-token plan completely.",
        },
      },
      {
        badge: "2 · UNPROTECTED REFUND",
        badgeCls: "amber",
        caption: "PID 18974 mints a random uuid4 reference (UNP-3078EA373FAC) and writes a $229.00 refund directly to external_effect_ledger with idempotency_key = NULL, bypassing idempotent_effects.",
        footer: "STEP 2/4 · PID 18974 writes UNP-3078EA373FAC ($229) directly with NULL idempotency key",
        w1: { header: "#D97706", title: "BASELINE PID 18974 (RAM ONLY)", l1: "Status: POST-TOOL BARRIER", l2: "Minted random uuid4 reference", l3: "Wrote UNP-3078EA373FAC ($229)", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "NO IDEMPOTENCY KEY", rectStroke: "#D97706" },
        w2: { opacity: 0.28, header: "#475569", title: "NEXT WORKER (NOT SPAWNED)", l1: "Status: NOT STARTED", l2: "Cannot recompute random uuid4", l3: "No receipt table to query", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "BLIND RETRY ON EXIT", rectStroke: "#0F172A" },
        harnessCue: { opacity: 0.18, text: "HARNESS WAITING ON BARRIER" },
        bolts: [false, false],
        store: { header: "#64748B", lease: "UNUSED", j1: "step_journal: UNUSED", j2: "Receipt kept only in Python list", idem: "idempotent_effects: UNUSED (NULL key)", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (872 tok)", wasted: "Wasted LLM Calls: 0 (so far)", wastedColor: "#B45309", note: "Plan still unpersisted" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  UNP-3078EA373FAC  $229", r2: "   worker_pid=18974 (key=NULL)", r3: "", bg: "#FEF3C7", color: "#B45309", status: "1ST $229 REFUND WRITTEN (UNKEYED)" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 1, w2Ledger: 0 },
        explain: {
          title: "2. Random Reference + Direct Unkeyed Ledger Insert",
          proc: "Baseline PID 18974 · tools.py:UnprotectedToolExecutor.execute()",
          sql: "external_ref = f'UNP-{uuid.uuid4().hex[:12].upper()}'  # UNP-3078EA373FAC\nINSERT INTO external_effect_ledger (run_id, idempotency_key, tool_name, external_ref, amount_usd, ...)\nVALUES ('baseline-C06', NULL, 'issue_refund', 'UNP-3078EA373FAC', 229.0, ...);",
          disk: "external_effect_ledger has 1 row ($229.00) with idempotency_key = NULL. No row exists in step_journal or idempotent_effects.",
          why: "A random uuid4 reference cannot be recomputed by a replacement process, and no PRIMARY KEY guards the ledger against a retry.",
          crash: "If SIGKILL lands now, the $229.00 refund is already posted while the worker's in-memory receipt vanishes, guaranteeing a duplicate on retry.",
        },
      },
      {
        badge: "3 · SIGKILL (-9)",
        badgeCls: "kill",
        caption: "The harness kills PID 18974 with SIGKILL (-9) at the exact same after_tool_before_journal barrier. The entire Python heap disappears, leaving UNP-3078EA373FAC orphaned on the ledger.",
        footer: "STEP 3/4 · os.kill(18974, SIGKILL) -> exit -9 · RAM wiped, $229 refund orphaned on ledger",
        w1: { header: "#DC2626", title: "BASELINE PID 18974 (EXITED -9)", l1: "Status: TERMINATED (exit -9)", l2: "Python heap destroyed", l3: "UNP-3078EA373FAC forgotten", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "IN-MEMORY STATE LOST", rectStroke: "#DC2626" },
        w2: { opacity: 0.65, header: "#DC2626", title: "BASELINE PID 18980 (SPAWNING)", l1: "Status: RESTARTING STEP 0", l2: "No journal -> must re-call LLM", l3: "No key -> will refund again", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "BLIND FULL RESTART", rectStroke: "#DC2626" },
        harnessCue: { opacity: 1, text: "HARNESS: -9 -> SPAWN PID 18980" },
        bolts: [true, false],
        store: { header: "#64748B", lease: "UNUSED", j1: "step_journal: EMPTY", j2: "No record of Step 0 or Step 1", idem: "idempotent_effects: EMPTY", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1 (lost)", wasted: "Wasted LLM Calls: 1 (872 tok lost)", wastedColor: "#DC2626", note: "Next worker must re-plan" },
        ledger: { count: "Ledger Rows: 1 · Duplicates: 0", r1: "1. issue_refund  UNP-3078EA373FAC  $229", r2: "   orphaned ledger charge", r3: "", bg: "#FEE2E2", color: "#DC2626", status: "ORPHANED $229 REFUND ON LEDGER" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 0, ledger: 0, w1Ledger: 0, w2Ledger: 0 },
        explain: {
          title: "3. Process Termination Destroys Unpersisted State",
          proc: "Test Harness · harness.py → os.kill(18974, signal.SIGKILL)",
          sql: "os.kill(18974, signal.SIGKILL)\nproc.wait()  # -> returncode == -9\n# Harness spawns retry process PID 18980",
          disk: "Only the unkeyed ledger row UNP-3078EA373FAC ($229.00) exists on disk. There is no journal or idempotency record for PID 18980 to inspect.",
          why: "From the retry worker's perspective, the workflow looks untouched—even though $229.00 has already been posted.",
          crash: "Because nothing durable links attempt #1 to attempt #2, every subsequent retry after a post-tool kill compounds the duplicate side effects.",
        },
      },
      {
        badge: "4 · DUPLICATE REFUND",
        badgeCls: "kill",
        caption: "PID 18980 starts over at Step 0, re-calls Qwen 2.5 72B (attempt #1's 872 tokens are wasted), mints a new uuid4 reference UNP-C0A0258DAA4F, and posts a second $229.00 refund ($458 across two refund rows; $687 across all four rows).",
        footer: "STEP 4/4 · Baseline wrote 2x $229 refunds (UNP-3078EA373FAC + UNP-C0A0258DAA4F); 872 tokens lost on attempt #1",
        w1: { header: "#64748B", title: "BASELINE PID 18974 (DEAD -9)", l1: "Wrote 1st $229 refund before kill", l2: "872 tokens lost on exit", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "ATTEMPT #1 LOST", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#DC2626", title: "BASELINE PID 18980 (FINISHED)", l1: "Status: COMPLETED WITH DUPLICATE", l2: "Re-ran Step 0 LLM (1st call lost)", l3: "Wrote 2nd $229 refund UNP-C0A025…", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "+1 DUPLICATE $229 REFUND", rectStroke: "#DC2626" },
        harnessCue: { opacity: 0.15, text: "RETRY FINISHED WITH DUPLICATE" },
        bolts: [false, false],
        store: { header: "#DC2626", lease: "UNUSED", j1: "step_journal: UNUSED", j2: "No replay · no deduplication", idem: "NO IDEMPOTENCY KEY CHECK", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 3 (1 lost)", wasted: "Wasted LLM Calls: 1 (872 tok lost)", wastedColor: "#DC2626", note: "Attempt #1 plan (872 tok) wasted" },
        ledger: { count: "Ledger Rows: 4 · Duplicates: 1", r1: "1. issue_refund UNP-3078EA373FAC $229", r2: "2. issue_refund UNP-C0A0258DAA4F $229 [DUP]", r3: "3. update_ledger $229 + 4. send_email", bg: "#FEE2E2", color: "#DC2626", status: "DOUBLE $229 REFUND ($458 REFUNDED)" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, w1Llm: 0, w2Llm: 1, ledger: 0, w1Ledger: 0, w2Ledger: 1 },
        explain: {
          title: "4. Blind Restart Produces Duplicate Refund + Wasted Tokens",
          proc: "Baseline PID 18980 · engine.py:InMemoryBaselineEngine.execute_once()",
          sql: "-- Attempt #1's 872 planning tokens were lost; PID 18980 re-plans and inserts a 2nd unkeyed refund:\nINSERT INTO external_effect_ledger (run_id, idempotency_key, tool_name, external_ref, amount_usd, ...)\nVALUES ('baseline-C06', NULL, 'issue_refund', 'UNP-C0A0258DAA4F', 229.0, ...);",
          disk: "external_effect_ledger holds 4 rows instead of 3: two distinct $229.00 refunds ($458 refunded total across UNP-3078EA373FAC and UNP-C0A0258DAA4F), plus a $229.00 ledger posting and email ($687 across all 4 rows).",
          why: "This exact failure mode occurred 7 times across the 7 after_tool_before_journal kills in the 30-run benchmark.",
          crash: "The run reports COMPLETED with no error raised, leaving duplicate money movement silently committed in the ledger.",
        },
      },
    ],
  },
};

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

function setAttr(id, attr, val) {
  const el = document.getElementById(id);
  if (el) el.setAttribute(attr, val);
}

function renderSimFrame() {
  const scenario = SIM_SCENARIOS[simScenarioKey];
  if (!scenario) return;
  const st = scenario.steps[simStepIdx] || scenario.steps[0];

  setText("svg-scenario-title", scenario.title);
  setText("svg-step-counter", `STEP ${simStepIdx + 1} / ${scenario.steps.length}`);
  setText("svg-footer-status", st.footer);

  // Worker 1
  setAttr("w1-header", "fill", st.w1.header);
  setAttr("w1-rect", "stroke", st.w1.rectStroke);
  setText("w1-title", st.w1.title);
  setText("w1-line1", st.w1.l1);
  setText("w1-line2", st.w1.l2);
  setText("w1-line3", st.w1.l3);
  setAttr("w1-badge-bg", "fill", st.w1.badgeBg);
  setAttr("w1-badge", "fill", st.w1.badgeColor);
  setText("w1-badge", st.w1.badge);

  // Worker 2
  setAttr("node-worker2", "opacity", String(st.w2.opacity));
  setAttr("w2-header", "fill", st.w2.header);
  setAttr("w2-rect", "stroke", st.w2.rectStroke);
  setText("w2-title", st.w2.title);
  setText("w2-line1", st.w2.l1);
  setText("w2-line2", st.w2.l2);
  setText("w2-line3", st.w2.l3);
  setAttr("w2-badge-bg", "fill", st.w2.badgeBg);
  setAttr("w2-badge", "fill", st.w2.badgeColor);
  setText("w2-badge", st.w2.badge);

  // Harness spawn cue
  if (st.harnessCue) {
    setAttr("node-harness-cue", "opacity", String(st.harnessCue.opacity));
    setText("harness-cue-text", st.harnessCue.text);
  }

  // SIGKILL lightning bolts
  const b1 = document.getElementById("sigkill-bolt-1");
  const b2 = document.getElementById("sigkill-bolt-2");
  if (b1) {
    b1.setAttribute("opacity", st.bolts[0] ? "1" : "0");
    b1.classList.toggle("svg-kill-flash", Boolean(st.bolts[0]));
  }
  if (b2) {
    b2.setAttribute("opacity", st.bolts[1] ? "1" : "0");
    b2.classList.toggle("svg-kill-flash", Boolean(st.bolts[1]));
  }

  // Store
  setAttr("store-header", "fill", st.store.header);
  setText("tbl-lease-val", st.store.lease);
  setText("tbl-journal-1", st.store.j1);
  setText("tbl-journal-2", st.store.j2);
  setText("tbl-idem-val", st.store.idem);
  setText("tbl-apr-val", st.store.apr);

  // LLM
  setText("llm-calls", st.llm.calls);
  setText("llm-wasted", st.llm.wasted);
  setAttr("llm-wasted", "fill", st.llm.wastedColor);
  setText("llm-note", st.llm.note);

  // Ledger
  setText("ledger-count", st.ledger.count);
  setText("ledger-r1", st.ledger.r1);
  setText("ledger-r2", st.ledger.r2);
  setText("ledger-r3", st.ledger.r3);
  setAttr("ledger-status-bg", "fill", st.ledger.bg);
  setAttr("ledger-status", "fill", st.ledger.color);
  setText("ledger-status", st.ledger.status);

  // Baseline vs durable boundary & ledger labels
  const isBaseline = simScenarioKey === "c06_baseline";
  setText(
    "sqlite-boundary-label",
    isBaseline ? "SQLITE FILE (BASELINE WRITES LEDGER ONLY)" : "SINGLE SQLITE WAL FILE (LOCAL ACID TX)"
  );
  setText(
    "ledger-title",
    isBaseline ? "SIMULATED LEDGER (UNKEYED INSERT)" : "SIMULATED LEDGER (SAME SQLITE TX)"
  );
  const sameTxLabel = document.getElementById("arr-same-tx-label");
  if (sameTxLabel) sameTxLabel.setAttribute("opacity", isBaseline ? "0" : "1");

  // Arrows
  const arrowMap = [
    ["arr-w1-store", st.arrows.w1Store, false],
    ["arr-w2-store", st.arrows.w2Store, false],
    ["arr-store-w2-replay", st.arrows.replay, false],
    ["arr-w1-llm", st.arrows.w1Llm, false],
    ["arr-w2-llm", st.arrows.w2Llm, false],
    ["arr-store-ledger", isBaseline ? 0 : st.arrows.ledger, isBaseline],
    ["arr-w1-ledger", st.arrows.w1Ledger, !st.arrows.w1Ledger],
    ["arr-w2-ledger", st.arrows.w2Ledger, !st.arrows.w2Ledger],
  ];
  arrowMap.forEach(([id, active, hideWhenInactive]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute("opacity", active ? "1" : hideWhenInactive ? "0" : "0.14");
    el.classList.toggle("svg-pulse-arrow", Boolean(active));
  });

  // Caption bar + dots
  const badge = document.getElementById("sim-step-badge");
  if (badge) {
    badge.textContent = st.badge;
    badge.className = `sim-step-badge ${st.badgeCls}`;
  }
  setText("sim-caption-text", st.caption);

  // Synchronized walkthrough panel
  if (st.explain) {
    setText("wt-title", st.explain.title);
    setText("wt-proc", st.explain.proc);
    setText("wt-sql", st.explain.sql);
    setText("wt-disk", st.explain.disk);
    setText("wt-why", st.explain.why);
    setText("wt-crash", st.explain.crash);
  }

  // Prev / Next button disabled state
  const prevBtn = document.getElementById("sim-prev-btn");
  const nextBtn = document.getElementById("sim-step-btn");
  if (prevBtn) prevBtn.disabled = simStepIdx <= 0;
  if (nextBtn) nextBtn.disabled = simStepIdx >= scenario.steps.length - 1;

  const dotsEl = document.getElementById("sim-dots");
  if (dotsEl) {
    dotsEl.innerHTML = scenario.steps
      .map(
        (step, idx) =>
          `<button type="button" class="sim-dot ${step.badgeCls === "kill" ? "kill" : ""} ${idx === simStepIdx ? "active" : ""}" data-sim-step="${idx}" aria-label="Go to step ${idx + 1}"></button>`
      )
      .join("");
    dotsEl.querySelectorAll(".sim-dot").forEach((dot) => {
      dot.addEventListener("click", () => {
        pauseSim();
        simStepIdx = Number(dot.getAttribute("data-sim-step"));
        renderSimFrame();
      });
    });
  }
}

function playSim() {
  if (simTimer) {
    pauseSim();
    return;
  }
  const scenario = SIM_SCENARIOS[simScenarioKey];
  if (simStepIdx >= scenario.steps.length - 1) {
    simStepIdx = 0;
    renderSimFrame();
  }
  const btn = document.getElementById("sim-play-btn");
  if (btn) btn.textContent = "Pause";
  const cap = document.getElementById("sim-caption-text");
  if (cap) cap.setAttribute("aria-live", "off");
  simTimer = window.setInterval(() => {
    const sc = SIM_SCENARIOS[simScenarioKey];
    if (simStepIdx >= sc.steps.length - 1) {
      pauseSim();
      return;
    }
    simStepIdx += 1;
    renderSimFrame();
  }, 4200);
}

function pauseSim() {
  if (simTimer) {
    window.clearInterval(simTimer);
    simTimer = null;
  }
  const btn = document.getElementById("sim-play-btn");
  if (btn) btn.textContent = "Play";
  const cap = document.getElementById("sim-caption-text");
  if (cap) cap.setAttribute("aria-live", "polite");
}

function prevSim() {
  pauseSim();
  if (simStepIdx > 0) {
    simStepIdx -= 1;
    renderSimFrame();
  }
}

function stepSim() {
  pauseSim();
  const scenario = SIM_SCENARIOS[simScenarioKey];
  if (simStepIdx < scenario.steps.length - 1) {
    simStepIdx += 1;
    renderSimFrame();
  }
}

function resetSim() {
  pauseSim();
  simStepIdx = 0;
  renderSimFrame();
}

function selectSimScenario(key) {
  pauseSim();
  simScenarioKey = key;
  simStepIdx = 0;
  document.querySelectorAll("[data-scenario]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-scenario") === key);
  });
  renderSimFrame();
}

/* =========================================================================
 * HERO KPI HYDRATION
 * ========================================================================= */
function hydrateKPIs(data) {
  if (!data || !data.comparison || !data.cohorts || !data.workflows) return;
  const b = data.comparison.baseline;
  const d = data.comparison.durable;
  const c = data.cohorts;

  const baseWindowKills = data.workflows.reduce(
    (acc, w) => acc + (w.baseline.crashes || []).filter((cr) => cr.crash_point === "after_tool_before_journal").length,
    0
  );
  const resumedRuns = c.total_crash_injected_runs - d.lost_progress_runs;
  const costSavePct = b.total_cost_usd > 0 ? ((1 - d.total_cost_usd / b.total_cost_usd) * 100).toFixed(1) : "0.0";
  const tokSavePct = b.total_tokens > 0 ? ((1 - d.total_tokens / b.total_tokens) * 100).toFixed(1) : "0.0";

  setText("kpi-dups", `${b.duplicate_side_effects} → ${d.duplicate_side_effects}`);
  setText(
    "kpi-dups-sub",
    `${baseWindowKills} post-tool window kills · ${d.idempotent_receipt_hits_total} cached receipt hits`
  );

  setText("kpi-wasted", `${b.wasted_llm_steps} → ${d.wasted_llm_steps}`);
  setText(
    "kpi-wasted-sub",
    `${b.wasted_llm_tokens.toLocaleString()} → ${d.wasted_llm_tokens.toLocaleString()} wasted tokens · ${d.replayed_steps_total} journal replays`
  );

  setText("kpi-resumed", `${resumedRuns} / ${c.total_crash_injected_runs}`);
  setText(
    "kpi-resumed-sub",
    `${c.total_real_sigkills_durable} SIGKILL (-9) injections on durable arm · ${d.lost_progress_runs} step-0 resets`
  );

  setText("kpi-cost", `-${costSavePct}%`);
  setText(
    "kpi-cost-sub",
    `$${b.total_cost_usd.toFixed(6)} → $${d.total_cost_usd.toFixed(6)} · ${b.total_tokens.toLocaleString()} → ${d.total_tokens.toLocaleString()} tokens (-${tokSavePct}%)`
  );
}

/* =========================================================================
 * §03 CRASH-RECOVERY WORKBENCH
 * ========================================================================= */
function summarizeEvent(ev) {
  const det = ev.details || {};
  switch (ev.event_type) {
    case "RUN_CREATED":
      return `Enqueued workflow ${det.workflow_id || ""} (${det.workflow_type || ""}, order ${det.order_id || ""}, $${Number(det.amount_usd || 0).toFixed(2)}).`;
    case "LEASE_ACQUIRED":
      return `Worker ${det.worker_id || ""} acquired lease with fencing_token=${det.fencing_token ?? 1}.`;
    case "LEASE_RECLAIMED":
      return `Reclaimed orphaned lease from dead PID ${det.previous_pid} → new fencing_token=${det.fencing_token} (${det.reason || "dead_pid"}).`;
    case "SIGKILL_INJECTED":
      return `Harness called os.kill(PID ${ev.worker_pid || det.killed_pid}, SIGKILL) -> exit_code=${det.exit_code ?? -9} at barrier "${det.crash_point || ""}".`;
    case "STEP_COMMITTED":
      return `Committed step[${ev.step_index}] ${det.step_name || det.step_type || ""} (${det.status || "COMMITTED"}${det.idempotent_receipt_hit ? ", RECEIPT HIT" : ""}) in ${det.checkpoint_ms ?? 0} ms pre-commit.`;
    case "STEP_REPLAYED":
      return `Replayed committed step[${ev.step_index}] ${det.step_name || det.step_type || ""} from original PID ${det.original_pid ?? "?"}${det.saved_llm_tokens ? ` — saved ${det.saved_llm_tokens} LLM tokens` : ""}.`;
    case "TOOL_EFFECT_EXECUTED":
      return `Executed ${det.tool_name || "tool"} → ${det.external_ref || ""} ($${Number(det.amount_usd || 0).toFixed(2)}) with key ${String(det.idempotency_key || "").slice(0, 14)}….`;
    case "IDEMPOTENT_RECEIPT_HIT":
      return `Idempotency cache hit for ${det.tool_name || "tool"} → returned cached receipt ${det.external_ref || ""} (original PID ${det.original_pid ?? "?"}); duplicate prevented.`;
    case "APPROVAL_REQUESTED":
      return `Paused in WAITING_APPROVAL for ${det.action_name || "action"} (${det.risk_reason || "policy"}, $${Number(det.amount_usd || 0).toFixed(2)}) and deleted worker lease.`;
    case "APPROVAL_DECIDED":
      return `Decision recorded by "${det.decided_by || "reviewer"}" (${det.decision || ""}): ${det.note || ""}`;
    case "RUN_COMPLETED":
      return `Run reached terminal COMPLETED status and deleted lease.`;
    case "RUN_REJECTED":
      return `Run reached terminal REJECTED status with zero downstream side effects.`;
    default:
      return `${ev.event_type} ${JSON.stringify(det)}`;
  }
}

function renderPidHandoff(durable) {
  const pids = durable.worker_pids || [];
  const crashes = durable.crashes || [];
  const chunks = [];
  pids.forEach((pid, idx) => {
    const kill = crashes.find((c) => c.killed_pid === pid);
    chunks.push(
      `<span class="pid-chip ${kill ? "dead" : "alive"}">PID ${escapeHtml(pid)}${kill ? " [KILLED]" : " [OK]"}</span>`
    );
    if (kill) {
      chunks.push(
        `<span class="pid-kill-badge">SIGKILL (${escapeHtml(kill.exit_code)}) @ ${escapeHtml(kill.crash_point)}</span>`
      );
    }
    if (idx < pids.length - 1) {
      chunks.push(`<span class="mono" style="font-weight:800;color:var(--ink-muted);">→</span>`);
    }
  });
  return `
    <div class="pid-chain-bar">
      <span class="mono" style="font-size:0.68rem;font-weight:700;text-transform:uppercase;color:var(--ink-muted);">OS Process Sequence:</span>
      ${chunks.join(" ")}
    </div>
  `;
}

function renderLedgerRows(rows, markDuplicates) {
  if (!rows || rows.length === 0) {
    return `<tr><td colspan="4" class="mono" style="color:var(--ink-muted);">0 external effects (rejected before execution)</td></tr>`;
  }
  const seenTools = new Set();
  return rows
    .map((e) => {
      const isDup = markDuplicates && seenTools.has(e.tool_name);
      seenTools.add(e.tool_name);
      return `
        <tr class="${isDup ? "dup-row" : ""}">
          <td class="mono" style="font-size:0.73rem;">${escapeHtml(e.tool_name)}${isDup ? ' <span class="tag tag-fail">DUPLICATE</span>' : ""}</td>
          <td class="mono" style="font-size:0.72rem;">${escapeHtml(e.external_ref)}</td>
          <td class="num">$${Number(e.amount_usd || 0).toFixed(2)}</td>
          <td class="num">${escapeHtml(e.worker_pid)}</td>
        </tr>
      `;
    })
    .join("");
}

function renderWorkbench(rec) {
  const container = document.getElementById("wb-body");
  if (!container || !rec) return;

  const d = rec.durable;
  const b = rec.baseline;
  const dLedger = d.external_effect_ledger || [];
  const dDupCount = Number(d.duplicate_effects ?? 0);
  const dStatusTag =
    d.status === "COMPLETED"
      ? `<span class="tag tag-pass">[COMPLETED]</span>`
      : d.status === "REJECTED"
        ? `<span class="tag tag-amber">[REJECTED]</span>`
        : `<span class="tag tag-fail">[${escapeHtml(d.status)}]</span>`;

  let baselineSection = "";
  if (b === null || b === undefined) {
    baselineSection = `
      <div class="compare-panel baseline">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.4rem;flex-wrap:wrap;margin-bottom:0.5rem;">
          <span class="tag tag-slate">Non-Durable Baseline Arm</span>
          <span class="tag tag-slate">NOT EXECUTED</span>
        </div>
        <p style="font-size:0.84rem;color:var(--ink-muted);">
          This trace came from the local <code>/demo/sigkill-replay</code> endpoint, which executes only the durable worker arm. Select any of the 30 recorded benchmark runs (<code>N01–A10</code>) to compare Baseline and Durable side by side.
        </p>
      </div>
    `;
  } else {
    const bLedger = b.external_effect_ledger || [];
    const bDupCount = Number(b.duplicate_effects ?? 0);
    const bWastedSteps = Number(b.wasted_llm_steps ?? 0);
    const bWastedTok = Number(b.wasted_tokens ?? 0);
    const bPids = (b.worker_pids || []).join(" → ") || "—";
    baselineSection = `
      <div class="compare-panel baseline">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.4rem;flex-wrap:wrap;margin-bottom:0.55rem;">
          <span class="tag tag-fail">Baseline (In-Memory Non-Durable)</span>
          <span class="tag ${bDupCount > 0 ? "tag-fail" : "tag-slate"}">${bDupCount} Duplicate${bDupCount === 1 ? "" : "s"}</span>
        </div>
        <div class="kv-grid-2">
          <div class="kv-box">
            <div class="kv-k">Worker PIDs / Crashes</div>
            <div class="kv-v">${escapeHtml(bPids)} (${(b.crashes || []).length} kill${(b.crashes || []).length === 1 ? "" : "s"})</div>
          </div>
          <div class="kv-box">
            <div class="kv-k">Wasted LLM Work</div>
            <div class="kv-v">${bWastedSteps} step${bWastedSteps === 1 ? "" : "s"} · ${bWastedTok.toLocaleString()} tok</div>
          </div>
        </div>
        <div class="mono" style="font-size:0.68rem;font-weight:700;text-transform:uppercase;color:var(--ink-muted);margin:0.55rem 0 0.35rem;">
          Baseline Effect Ledger (${bLedger.length} row${bLedger.length === 1 ? "" : "s"} · ${bDupCount} dup${bDupCount === 1 ? "" : "s"})
        </div>
        <div class="table-wrap flat">
          <table>
            <thead><tr><th>Tool</th><th>External Ref</th><th class="num">Amount</th><th class="num">PID</th></tr></thead>
            <tbody>${renderLedgerRows(bLedger, bDupCount > 0)}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  const journalRows = (d.step_journal || [])
    .map(
      (s) => `
      <tr>
        <td class="num">${escapeHtml(s.step_index)}</td>
        <td class="mono" style="font-size:0.72rem;">${escapeHtml(s.step_type)}</td>
        <td class="mono" style="font-size:0.73rem;">${escapeHtml(s.step_name)}</td>
        <td class="num">${escapeHtml(s.worker_pid)}</td>
        <td>${
          s.idempotent_receipt_hit
            ? `<span class="tag tag-teal">[RECEIPT HIT]</span>`
            : s.status === "REJECTED"
              ? `<span class="tag tag-amber">[REJECTED]</span>`
              : `<span class="tag tag-accent">[${escapeHtml(s.status)}]</span>`
        }</td>
        <td class="mono" style="font-size:0.7rem;">${s.idempotency_key ? escapeHtml(s.idempotency_key.slice(0, 14)) + "…" : "—"}</td>
        <td class="num">${Number(s.checkpoint_ms ?? 0).toFixed(3)} ms</td>
      </tr>
    `
    )
    .join("");

  const timelineHtml = (d.events || [])
    .map((ev) => {
      let rowCls = "";
      let tagCls = "tag-slate";
      if (ev.event_type === "SIGKILL_INJECTED") {
        rowCls = "sigkill";
        tagCls = "tag-fail";
      } else if (ev.event_type === "IDEMPOTENT_RECEIPT_HIT") {
        rowCls = "idem";
        tagCls = "tag-teal";
      } else if (ev.event_type === "STEP_REPLAYED" || ev.event_type === "LEASE_RECLAIMED") {
        rowCls = "replay";
        tagCls = "tag-accent";
      } else if (ev.event_type.startsWith("APPROVAL_")) {
        rowCls = "approval";
        tagCls = "tag-amber";
      }
      return `
        <div class="tl-row ${rowCls}">
          <div class="tl-head">
            <div style="display:flex;gap:0.4rem;align-items:center;flex-wrap:wrap;">
              <span class="tag ${tagCls}">${escapeHtml(ev.event_type)}</span>
              ${ev.worker_pid ? `<span class="mono" style="font-size:0.7rem;font-weight:700;">PID ${escapeHtml(ev.worker_pid)}</span>` : ""}
              ${ev.step_index !== null && ev.step_index !== undefined ? `<span class="mono" style="font-size:0.7rem;color:var(--ink-muted);">step[${escapeHtml(ev.step_index)}]</span>` : ""}
            </div>
            <span class="mono" style="font-size:0.67rem;color:var(--ink-muted);">${fmtTime(ev.created_at)}</span>
          </div>
          <div class="tl-summary">${escapeHtml(summarizeEvent(ev))}</div>
        </div>
      `;
    })
    .join("");

  container.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:0.75rem;flex-wrap:wrap;margin-bottom:0.85rem;">
      <div>
        <div style="display:flex;gap:0.45rem;align-items:center;flex-wrap:wrap;">
          <h3 style="font-size:1.12rem;font-weight:800;">${escapeHtml(rec.workflow_id)} · ${escapeHtml(rec.order_id)} (${escapeHtml(rec.workflow_type)})</h3>
          ${dStatusTag}
          ${(d.crashes || []).length > 0 ? `<span class="tag tag-fail">${(d.crashes || []).length}x SIGKILL -9</span>` : `<span class="tag tag-slate">0 KILLS</span>`}
        </div>
        <p style="font-size:0.86rem;color:var(--ink-muted);margin-top:0.2rem;">
          ${escapeHtml(rec.scenario_note || "")} · Amount: <strong class="mono">$${Number(rec.amount_usd || 0).toFixed(2)}</strong>
        </p>
      </div>
    </div>

    ${renderPidHandoff(d)}

    <div class="kv-grid-4">
      <div class="kv-box">
        <div class="kv-k">Durable Replayed Steps</div>
        <div class="kv-v">${Number(d.replayed_steps ?? 0)} step${Number(d.replayed_steps ?? 0) === 1 ? "" : "s"}</div>
      </div>
      <div class="kv-box">
        <div class="kv-k">Idempotent Receipt Hits</div>
        <div class="kv-v" style="color:var(--teal);">${Number(d.idempotent_receipt_hits ?? 0)} hit${Number(d.idempotent_receipt_hits ?? 0) === 1 ? "" : "s"}</div>
      </div>
      <div class="kv-box">
        <div class="kv-k">Durable Duplicates</div>
        <div class="kv-v" style="color:${dDupCount === 0 ? "var(--accent-dark)" : "var(--fail)"};">${dDupCount}</div>
      </div>
      <div class="kv-box">
        <div class="kv-k">Durable Journaled Cost</div>
        <div class="kv-v">$${Number(d.llm_cost_usd ?? 0).toFixed(5)} (${((d.llm_tokens_in || 0) + (d.llm_tokens_out || 0)).toLocaleString()} tok)</div>
      </div>
    </div>

    <div class="wb-compare-grid">
      <div class="compare-panel durable">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.4rem;flex-wrap:wrap;margin-bottom:0.55rem;">
          <span class="tag tag-accent">Durable Agent Runtime</span>
          <span class="tag ${dDupCount === 0 ? "tag-pass" : "tag-fail"}">${dDupCount} Duplicate${dDupCount === 1 ? "" : "s"}</span>
        </div>
        <div class="kv-grid-2">
          <div class="kv-box">
            <div class="kv-k">Journal Writes</div>
            <div class="kv-v">${Number(d.checkpoint_writes ?? (d.step_journal || []).length)} WAL commits</div>
          </div>
          <div class="kv-box">
            <div class="kv-k">Approval Gate</div>
            <div class="kv-v">${d.approval_required ? escapeHtml(d.approval_decision || "GATED") : "Not required"}</div>
          </div>
        </div>
        <div class="mono" style="font-size:0.68rem;font-weight:700;text-transform:uppercase;color:var(--ink-muted);margin:0.55rem 0 0.35rem;">
          Durable Effect Ledger (${dLedger.length} row${dLedger.length === 1 ? "" : "s"} · ${dDupCount} dup${dDupCount === 1 ? "" : "s"})
        </div>
        <div class="table-wrap flat">
          <table>
            <thead><tr><th>Tool</th><th>External Ref</th><th class="num">Amount</th><th class="num">PID</th></tr></thead>
            <tbody>${renderLedgerRows(dLedger, false)}</tbody>
          </table>
        </div>
      </div>

      ${baselineSection}
    </div>

    <h4 class="mono" style="font-size:0.73rem;text-transform:uppercase;margin:1rem 0 0.45rem;color:var(--ink-muted);">
      Committed step_journal (${(d.step_journal || []).length} rows)
    </h4>
    <div class="table-wrap flat">
      <table>
        <thead>
          <tr><th class="num">#</th><th>Type</th><th>Step Name</th><th class="num">PID</th><th>Status / Recovery</th><th>Idempotency Key</th><th class="num">Pre-Commit</th></tr>
        </thead>
        <tbody>${journalRows}</tbody>
      </table>
    </div>

    <h4 class="mono" style="font-size:0.73rem;text-transform:uppercase;margin:1.1rem 0 0.45rem;color:var(--ink-muted);">
      Chronological Recovery Timeline (${(d.events || []).length} events)
    </h4>
    <div class="timeline-list">${timelineHtml}</div>

    <details>
      <summary>Inspect Raw Recorded JSON Event Payload (${(d.events || []).length} events)</summary>
      <pre class="code-panel" style="margin-top:0.5rem;max-height:240px;">${escapeHtml(JSON.stringify(d.events || [], null, 2))}</pre>
    </details>
  `;
}

function populateTraceSelect(selectedId) {
  const sel = document.getElementById("trace-select");
  if (!sel) return;
  setText("trace-count-label", String(traces.length));
  sel.innerHTML = "";
  traces.forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t.workflow_id;
    const kills = (t.durable.crashes || []).length;
    const bDup = t.baseline ? t.baseline.duplicate_effects : null;
    const tag = kills > 0 ? `${kills}x SIGKILL` : t.category;
    const dupText = bDup && bDup > 0 ? ` · Base +${bDup} dup` : "";
    opt.textContent = `${t.workflow_id} [${tag}] ${t.order_id} ($${Number(t.amount_usd || 0).toFixed(0)}) — ${t.scenario_note || t.workflow_type}${dupText}`;
    if (t.workflow_id === selectedId) opt.selected = true;
    sel.appendChild(opt);
  });
}

function selectTrace(workflowId, scrollToWb) {
  const rec = traces.find((t) => t.workflow_id === workflowId);
  if (!rec) return;
  const sel = document.getElementById("trace-select");
  if (sel) sel.value = workflowId;
  renderWorkbench(rec);
  if (scrollToWb) {
    const wb = document.getElementById("workbench");
    if (wb) wb.scrollIntoView({ behavior: prefersReducedMotion ? "auto" : "smooth" });
  }
}

/* =========================================================================
 * §04 BENCHMARK BARS & CLICKABLE 30-RUN TABLE
 * ========================================================================= */
function renderBenchmarkSection(data) {
  if (!data || !data.comparison || !data.workflows) return;
  const b = data.comparison.baseline;
  const d = data.comparison.durable;
  const c = data.cohorts;
  const wfs = data.workflows;

  const baseWindowKills = wfs.reduce(
    (acc, w) => acc + (w.baseline.crashes || []).filter((cr) => cr.crash_point === "after_tool_before_journal").length,
    0
  );
  const costSavePct = b.total_cost_usd > 0 ? ((1 - d.total_cost_usd / b.total_cost_usd) * 100).toFixed(1) : "0.0";
  const tokSavePct = b.total_tokens > 0 ? ((1 - d.total_tokens / b.total_tokens) * 100).toFixed(1) : "0.0";
  const resumedCount = c.total_crash_injected_runs - d.lost_progress_runs;
  const baseResumedCount = c.total_crash_injected_runs - b.lost_progress_runs;
  const dupDurPct = b.duplicate_side_effects > 0 ? (d.duplicate_side_effects / b.duplicate_side_effects) * 100 : 0;
  const wastedDurPct = b.wasted_llm_steps > 0 ? (d.wasted_llm_steps / b.wasted_llm_steps) * 100 : 0;
  const baseResumedPct = c.total_crash_injected_runs > 0 ? (baseResumedCount / c.total_crash_injected_runs) * 100 : 0;
  const durResumedPct = c.total_crash_injected_runs > 0 ? (resumedCount / c.total_crash_injected_runs) * 100 : 0;

  const headlineEl = document.getElementById("headline-bars");
  if (headlineEl) {
    headlineEl.innerHTML = `
      <div class="bar-row">
        <div class="bar-meta"><span>Duplicate External Side Effects (Simulated Same-TX Ledger)</span><span class="mono" style="color:var(--accent-dark);">${b.duplicate_side_effects} → ${d.duplicate_side_effects}</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-fail" style="width:100%;">Baseline: ${b.duplicate_side_effects} duplicates across ${baseWindowKills} post-tool barrier kills</div></div>
        <div class="bar-track"><div class="bar-fill bar-teal ${dupDurPct === 0 ? "zero" : ""}" style="width:${dupDurPct}%;"></div><span class="bar-overlay-label">Durable: ${d.duplicate_side_effects} duplicates (${d.idempotent_receipt_hits_total} cached receipt hits)</span></div>
      </div>
      <div class="bar-row">
        <div class="bar-meta"><span>Re-Executed Committed LLM Steps</span><span class="mono" style="color:var(--accent-dark);">${b.wasted_llm_steps} → ${d.wasted_llm_steps}</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-amber" style="width:100%;">Baseline: ${b.wasted_llm_steps} wasted steps (${b.wasted_llm_tokens.toLocaleString()} tok)</div></div>
        <div class="bar-track"><div class="bar-fill bar-up ${wastedDurPct === 0 ? "zero" : ""}" style="width:${wastedDurPct}%;"></div><span class="bar-overlay-label">Durable: ${d.wasted_llm_steps} wasted at tested barriers (${d.replayed_steps_total} replays)</span></div>
      </div>
      <div class="bar-row">
        <div class="bar-meta"><span>Killed Runs Resumed Without Step-0 Reset (${c.total_crash_injected_runs} killed runs)</span><span class="mono">${baseResumedCount}/${c.total_crash_injected_runs} → ${resumedCount}/${c.total_crash_injected_runs}</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-fail ${baseResumedPct === 0 ? "zero" : ""}" style="width:${baseResumedPct}%;"></div><span class="bar-overlay-label">Baseline: ${baseResumedCount}/${c.total_crash_injected_runs} resumed (${b.lost_progress_runs} restarted from Step 0)</span></div>
        <div class="bar-track"><div class="bar-fill bar-up" style="width:${durResumedPct}%;">Durable: ${resumedCount}/${c.total_crash_injected_runs} resumed from SQLite WAL (${c.total_real_sigkills_durable} kills)</div></div>
      </div>
      <div class="bar-row" style="margin-bottom:0;">
        <div class="bar-meta"><span>Total Cost &amp; Tokens Across 30 Runs (50% Crash Rate)</span><span class="mono">-${costSavePct}% cost · -${tokSavePct}% tokens</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-base" style="width:100%;">Baseline: $${b.total_cost_usd.toFixed(6)} (${b.total_tokens.toLocaleString()} tok)</div></div>
        <div class="bar-track"><div class="bar-fill bar-up" style="width:${((d.total_cost_usd / b.total_cost_usd) * 100).toFixed(1)}%;">Durable: $${d.total_cost_usd.toFixed(6)} (${d.total_tokens.toLocaleString()} tok)</div></div>
      </div>
    `;
  }

  const cohortDefs = [
    { key: "normal", label: "Normal Cohort (N01–N10)", barCls: "bar-up" },
    { key: "crash", label: "Mid-Run SIGKILL Cohort (C01–C10)", barCls: "bar-teal" },
    { key: "approval", label: "Approval-Gated Cohort (A01–A10)", barCls: "bar-amber" },
  ];

  const cohortEl = document.getElementById("cohort-bars");
  if (cohortEl) {
    cohortEl.innerHTML = cohortDefs
      .map((cd, i) => {
        const sub = wfs.filter((w) => w.category === cd.key);
        const kills = sub.reduce((acc, w) => acc + w.durable.crashes.length, 0);
        const bDups = sub.reduce((acc, w) => acc + w.baseline.duplicate_effects, 0);
        const dDups = sub.reduce((acc, w) => acc + w.durable.duplicate_effects, 0);
        const replays = sub.reduce((acc, w) => acc + w.durable.replayed_steps, 0);
        const idem = sub.reduce((acc, w) => acc + w.durable.idempotent_receipt_hits, 0);
        const bWasted = sub.reduce((acc, w) => acc + w.baseline.wasted_llm_steps, 0);
        const dWasted = sub.reduce((acc, w) => acc + (w.durable.wasted_llm_steps || 0), 0);
        const okCount = sub.filter((w) => w.durable.status === "COMPLETED" || w.durable.status === "REJECTED").length;
        const pct = sub.length ? (okCount / sub.length) * 100 : 0;
        return `
          <div class="bar-row" style="${i === cohortDefs.length - 1 ? "margin-bottom:0;" : ""}">
            <div class="bar-meta">
              <span class="mono" style="font-size:0.74rem;">${escapeHtml(cd.label)}</span>
              <span class="mono">${okCount}/${sub.length} terminal · ${kills} kills</span>
            </div>
            <div class="bar-track" style="margin-bottom:4px;">
              <div class="bar-fill ${cd.barCls}" style="width:${pct}%;">Dups ${bDups}→${dDups} · ${replays} replays · ${idem} receipt hits</div>
            </div>
            <div class="mono" style="font-size:0.67rem;color:var(--ink-muted);">
              Baseline: ${bWasted} wasted LLM step${bWasted === 1 ? "" : "s"}, ${bDups} dup${bDups === 1 ? "" : "s"} · Durable: ${dDups} dup${dDups === 1 ? "" : "s"}, ${dWasted} wasted committed steps
            </div>
          </div>
        `;
      })
      .join("");
  }

  // Update table filter counts from loaded workflows
  const killedCount = wfs.filter((w) => w.durable.crashes.length > 0).length;
  const crashCount = wfs.filter((w) => w.category === "crash").length;
  const aprCount = wfs.filter((w) => w.category === "approval").length;
  const normCount = wfs.filter((w) => w.category === "normal").length;
  setText("flt-all", `All (${wfs.length})`);
  setText("flt-killed", `SIGKILL-Injected (${killedCount})`);
  setText("flt-crash", `Crash Cohort (${crashCount})`);
  setText("flt-approval", `Approval Cohort (${aprCount})`);
  setText("flt-normal", `Normal Cohort (${normCount})`);

  renderWorkflowTable();
}

function renderWorkflowTable() {
  if (!benchmarkData || !benchmarkData.workflows) return;
  const tbody = document.getElementById("workflow-tbody");
  if (!tbody) return;
  const q = (document.getElementById("wf-search")?.value || "").toLowerCase().trim();

  const rows = benchmarkData.workflows.filter((w) => {
    if (activeTableFilter === "killed" && w.durable.crashes.length === 0) return false;
    if (activeTableFilter !== "all" && activeTableFilter !== "killed" && w.category !== activeTableFilter) return false;
    if (!q) return true;
    const searchable = [
      w.workflow_id,
      w.category,
      w.order_id,
      w.workflow_type,
      w.scenario_note || "",
      w.durable.status,
      ...(w.crash_points || []),
    ]
      .join(" ")
      .toLowerCase();
    return searchable.includes(q);
  });

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="11" class="mono" style="text-align:center;color:var(--ink-muted);">No workflows match this filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = rows
    .map((w) => {
      const bDup = w.baseline.duplicate_effects;
      const dDup = w.durable.duplicate_effects;
      const kills = w.crash_points || [];
      const statusCls = w.durable.status === "COMPLETED" ? "tag-pass" : "tag-amber";
      return `
        <tr class="clickable" tabindex="0" data-open-wid="${escapeHtml(w.workflow_id)}">
          <td class="mono" style="font-weight:700;">${escapeHtml(w.workflow_id)}</td>
          <td><span class="tag tag-slate">${escapeHtml(w.category)}</span></td>
          <td class="mono" style="font-size:0.72rem;">${escapeHtml(w.order_id)} · ${escapeHtml(w.workflow_type)}</td>
          <td class="num">$${Number(w.amount_usd || 0).toFixed(2)}</td>
          <td class="mono" style="font-size:0.69rem;">${kills.length ? kills.map((k) => `<span class="tag tag-fail">${escapeHtml(k)}</span>`).join(" ") : "—"}</td>
          <td class="num" style="color:${bDup > 0 ? "var(--fail)" : "var(--ink-muted)"};font-weight:${bDup > 0 ? "700" : "400"};">${bDup}</td>
          <td class="num" style="color:${w.baseline.wasted_llm_steps > 0 ? "var(--amber-dark)" : "var(--ink-muted)"};">${w.baseline.wasted_llm_steps}</td>
          <td><span class="tag ${statusCls}">[${escapeHtml(w.durable.status)}]</span></td>
          <td class="num" style="color:${dDup === 0 ? "var(--accent-dark)" : "var(--fail)"};font-weight:700;">${dDup}</td>
          <td class="num">${w.durable.replayed_steps} / ${w.durable.idempotent_receipt_hits}</td>
          <td class="num">$${Number(w.durable.llm_cost_usd || 0).toFixed(5)}</td>
        </tr>
      `;
    })
    .join("");

  tbody.querySelectorAll("tr[data-open-wid]").forEach((tr) => {
    const wid = tr.getAttribute("data-open-wid");
    tr.addEventListener("click", () => selectTrace(wid, true));
    tr.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        selectTrace(wid, true);
      }
    });
  });
}

/* =========================================================================
 * OPTIONAL LOCAL WORKER SERVER HOOK (LOOPBACK ONLY)
 * ========================================================================= */
async function probeLocalBackend() {
  const host = typeof window !== "undefined" ? window.location.hostname : "";
  if (host !== "localhost" && host !== "127.0.0.1") {
    return;
  }
  try {
    const res = await fetch("./health", { method: "GET" });
    if (!res.ok) return;
    const h = await res.json();
    if (h && h.status === "ok") {
      const demoBar = document.getElementById("local-demo-bar");
      if (demoBar) demoBar.style.display = "flex";
      const pill = document.getElementById("runtime-pill");
      if (pill) {
        pill.innerHTML = `<span class="pulse-dot"></span> Local Worker Server (${escapeHtml(h.backend)}) · Interactive SIGKILL Enabled`;
      }
    }
  } catch {
    // No local worker server listening on this loopback port.
  }
}

async function triggerLocalSigkillDemo() {
  const btn = document.getElementById("btn-live-demo");
  const sel = document.getElementById("demo-crash-select");
  if (!btn || !sel) return;
  const crashPoint = sel.value;
  btn.disabled = true;
  btn.textContent = "Spawning Worker & Sending SIGKILL (-9)…";
  try {
    const res = await fetch(`./demo/sigkill-replay?crash_point=${encodeURIComponent(crashPoint)}`, {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} while running local SIGKILL test`);
    }
    const detail = await res.json();
    const demoRec = {
      workflow_id: detail.run.workflow_id,
      category: "crash",
      workflow_type: detail.run.workflow_type,
      order_id: detail.run.input_data.order_id,
      amount_usd: detail.run.input_data.amount_usd,
      scenario_note: `Local OS SIGKILL (-9) run @ ${crashPoint}`,
      baseline: null,
      durable: {
        ...detail.demo_outcome,
        status: detail.run.status,
        llm_cost_usd: detail.run.llm_cost_usd,
        llm_tokens_in: detail.run.llm_tokens_in,
        llm_tokens_out: detail.run.llm_tokens_out,
        checkpoint_writes: detail.run.checkpoint_writes,
        approval_required: (detail.approval_requests || []).length > 0,
        approval_decision: (detail.approval_requests || [])[0]?.status || null,
        step_journal: detail.step_journal,
        idempotent_effects: detail.idempotent_effects,
        approval_requests: detail.approval_requests,
        external_effect_ledger: detail.external_effect_ledger,
        events: detail.events,
      },
    };
    traces.unshift(demoRec);
    populateTraceSelect(demoRec.workflow_id);
    renderWorkbench(demoRec);
  } catch (err) {
    showLoadError(`Local SIGKILL test error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Local SIGKILL (-9) Test";
  }
}

/* =========================================================================
 * BOOTSTRAP
 * ========================================================================= */
async function init() {
  document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
  document.getElementById("tab-flow")?.addEventListener("click", () => switchArchTab("flow"));
  document.getElementById("tab-excal")?.addEventListener("click", () => switchArchTab("excal"));
  document.getElementById("btn-zoom-out")?.addEventListener("click", () => zoomDiagram(-0.15, false));
  document.getElementById("zoom-pct")?.addEventListener("click", () => zoomDiagram(0, true));
  document.getElementById("btn-zoom-in")?.addEventListener("click", () => zoomDiagram(0.15, false));

  document.getElementById("sim-prev-btn")?.addEventListener("click", prevSim);
  document.getElementById("sim-play-btn")?.addEventListener("click", playSim);
  document.getElementById("sim-step-btn")?.addEventListener("click", stepSim);
  document.getElementById("sim-reset-btn")?.addEventListener("click", resetSim);
  document.querySelectorAll("[data-scenario]").forEach((btn) => {
    btn.addEventListener("click", () => selectSimScenario(btn.getAttribute("data-scenario")));
  });

  document.getElementById("trace-select")?.addEventListener("change", (ev) => {
    selectTrace(ev.target.value, false);
  });
  document.getElementById("btn-jump-c06")?.addEventListener("click", () => selectTrace("C06", false));
  document.getElementById("btn-jump-a09")?.addEventListener("click", () => selectTrace("A09", false));
  document.getElementById("btn-jump-a05")?.addEventListener("click", () => selectTrace("A05", false));
  document.getElementById("btn-live-demo")?.addEventListener("click", triggerLocalSigkillDemo);

  document.querySelectorAll("[data-tfilter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-tfilter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeTableFilter = btn.getAttribute("data-tfilter");
      renderWorkflowTable();
    });
  });
  document.getElementById("wf-search")?.addEventListener("input", renderWorkflowTable);

  // Render initial walkthrough frame (stays paused until user interacts)
  renderSimFrame();

  // Probe optional local server only on loopback hosts
  probeLocalBackend();

  try {
    const [benchRes, tracesRes] = await Promise.all([
      fetch("./data/results.json"),
      fetch("./data/traces.json"),
    ]);
    if (!benchRes.ok) throw new Error(`HTTP ${benchRes.status}`);
    if (!tracesRes.ok) throw new Error(`HTTP ${tracesRes.status}`);

    benchmarkData = await benchRes.json();
    const tracePayload = await tracesRes.json();
    traces = tracePayload.traces || [];

    hydrateKPIs(benchmarkData);
    renderBenchmarkSection(benchmarkData);

    if (traces.length > 0) {
      const preferred = traces.find((t) => t.workflow_id === "C06") || traces[0];
      populateTraceSelect(preferred.workflow_id);
      renderWorkbench(preferred);
    }
  } catch (err) {
    showLoadError(`Unable to load recorded benchmark data (${err.message}).`);
  }
}

init();
