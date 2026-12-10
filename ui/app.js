"use strict";

let benchmarkData = null;
let traces = [];
let activeTableFilter = "all";
let currentZoom = 1.0;

// Animated SIGKILL simulation state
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
 * §02 TAB SWITCHING & EXCALIDRAW ZOOM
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
 * §02 INTERACTIVE ANIMATED SVG SIGKILL SCENARIOS (100% REAL RECORDED DATA)
 * ========================================================================= */
const SIM_SCENARIOS = {
  c06_durable: {
    title: "SCENARIO C06 · DURABLE RUNTIME · SIGKILL AFTER STEP 1 SIDE EFFECT BEFORE JOURNAL COMMIT",
    steps: [
      {
        badge: "STEP 1 · LEASE",
        badgeCls: "",
        caption: "Worker PID 18996 acquires fencing lease #1 for C06 (ORD-5006, $229.00 refund) and calls Qwen 2.5 72B for Step 0 (LLM_PLAN).",
        footer: "STATE: Worker PID 18996 active · fencing_token=1 · Calling Qwen 2.5 72B for Step 0 plan",
        w1: { header: "#0F172A", title: "WORKER PID 18996 (LEASE #1)", l1: "Status: RUNNING", l2: "Step 0: LLM_PLAN (Qwen 72B)", l3: "Planned: refund → ledger → email", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "ACTIVE OS SUBPROCESS", rectStroke: "#15803D" },
        w2: { opacity: 0.32, header: "#475569", title: "WORKER PID 19003 (STANDBY)", l1: "Status: NOT SPAWNED", l2: "Awaiting failover if PID 18996 dies", l3: "fencing_token: —", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "STANDBY", rectStroke: "#0F172A" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "owner=PID 18996 · token=1 · ACTIVE", j1: "[0] LLM_PLAN: COMMITTED (PID 18996)", j2: "[1] issue_refund: pending...", idem: "empty (awaiting Step 1 tool)", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Step 0 plan committed to step_journal" },
        ledger: { count: "Physical Effects: 0 · Duplicates: 0", r1: "— awaiting Step 1 —", r2: "", r3: "", bg: "#DCFCE7", color: "#166534", status: "0 DUPLICATES VERIFIED" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, llm: 1, ledger: 0, handoff: 0 },
      },
      {
        badge: "STEP 2 · TOOL EXEC",
        badgeCls: "teal",
        caption: "PID 18996 computes SHA-256 key 780ac8cabfec09… and atomically inserts idempotent_effects + REF-780AC8CABFEC ($229.00) BEFORE step_journal[1] commits.",
        footer: "STATE: Tool side effect REF-780AC8CABFEC ($229.00) persisted · step_journal[1] NOT YET COMMITTED (crash window open!)",
        w1: { header: "#0F766E", title: "WORKER PID 18996 (LEASE #1)", l1: "Status: IN CRASH WINDOW", l2: "Executed issue_refund ($229.00)", l3: "About to commit step_journal[1]…", badgeBg: "#CCFBF1", badgeColor: "#0F766E", badge: "PRE-JOURNAL BARRIER", rectStroke: "#0F766E" },
        w2: { opacity: 0.32, header: "#475569", title: "WORKER PID 19003 (STANDBY)", l1: "Status: NOT SPAWNED", l2: "Awaiting failover", l3: "fencing_token: —", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "STANDBY", rectStroke: "#0F172A" },
        bolts: [false, false],
        store: { header: "#0F766E", lease: "owner=PID 18996 · token=1 · ACTIVE", j1: "[0] LLM_PLAN: COMMITTED (PID 18996)", j2: "[1] issue_refund: UNCOMMITTED!", idem: "key=780ac8cabfec09… → REF-780AC8CABFEC", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Plan safely persisted in WAL" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   executed_by_pid=18996", r3: "", bg: "#CCFBF1", color: "#0F766E", status: "1 REFUND WRITTEN · RECEIPT CACHED" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, llm: 0, ledger: 1, handoff: 0 },
      },
      {
        badge: "STEP 3 · SIGKILL -9",
        badgeCls: "kill",
        caption: "REAL KERNEL SIGKILL (-9) strikes Worker PID 18996 (exit code -9) inside the tool-to-journal window! Process memory vanishes; SQLite WAL retains Step 0 + receipt REF-780AC8CABFEC.",
        footer: "CRASH: os.kill(18996, signal.SIGKILL) → returncode -9 · step_journal[1] missing, idempotent_effects preserved!",
        w1: { header: "#DC2626", title: "WORKER PID 18996 (KILLED -9)", l1: "Status: DEAD (exit -9)", l2: "RAM wiped before journal[1] commit", l3: "Lease #1 orphaned on dead PID", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "SIGKILL (-9) TERMINATED", rectStroke: "#DC2626" },
        w2: { opacity: 0.55, header: "#475569", title: "WORKER PID 19003 (SPAWNING)", l1: "Status: BOOTING", l2: "os.kill(18996, 0) → ProcessLookupError", l3: "Preparing lease reclaim…", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "FAILOVER TRIGGERED", rectStroke: "#D97706" },
        bolts: [true, false],
        store: { header: "#15803D", lease: "owner=PID 18996 (DEAD) · token=1", j1: "[0] LLM_PLAN: SURVIVED IN WAL", j2: "[1] issue_refund: MISSING (killed)", idem: "key=780ac8cabfec09… SURVIVED IN WAL", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "No retry call needed on recovery" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   (already paid by dead PID 18996)", r3: "", bg: "#FEF3C7", color: "#B45309", status: "DANGER WINDOW: NAIVE RETRY DUPLICATES" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, llm: 0, ledger: 0, handoff: 1 },
      },
      {
        badge: "STEP 4 · RECLAIM & REPLAY",
        badgeCls: "",
        caption: "Replacement Worker PID 19003 reclaims the lease (fencing_token = 2) and replays Step 0 (LLM_PLAN) directly from step_journal — skipping Qwen 2.5 72B and saving 858 committed tokens.",
        footer: "RECOVERY: LEASE_RECLAIMED (PID 18996 → 19003, token=2) · STEP_REPLAYED[0] saved 858 committed tokens!",
        w1: { header: "#DC2626", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "Lease #1 superseded by PID 19003", l3: "No further writes possible", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "SUPERSEDED (TOKEN 1)", rectStroke: "#DC2626" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19003 (LEASE #2)", l1: "Status: REPLAYING JOURNAL", l2: "STEP_REPLAYED[0] LLM_PLAN (0 tok)", l3: "Advancing to missing Step 1…", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "RECLAIMED LEASE · TOKEN 2", rectStroke: "#15803D" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "owner=PID 19003 · token=2 · RECLAIMED", j1: "[0] LLM_PLAN: REPLAYED → PID 19003", j2: "[1] issue_refund: re-attempting…", idem: "key=780ac8cabfec09… READY FOR LOOKUP", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "SKIPPED! Step 0 replayed from WAL" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   awaiting Step 1 idempotency check", r3: "", bg: "#DCFCE7", color: "#166534", status: "0 DUPLICATES · STEP 0 SKIPPED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 1, llm: 0, ledger: 0, handoff: 0 },
      },
      {
        badge: "STEP 5 · RECEIPT HIT",
        badgeCls: "teal",
        caption: "PID 19003 derives identical key 780ac8cabfec09… → hits fast-path idempotent_effects lookup (backed by ON CONFLICT DO NOTHING) → skips external refund, commits step_journal[1] with receipt REF-780AC8CABFEC!",
        footer: "IDEMPOTENCY HIT: Prevented duplicate $229.00 refund! Cached REF-780AC8CABFEC committed to step_journal[1].",
        w1: { header: "#DC2626", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "Original executor of REF-780AC8CABFEC", l3: "Lease #1 superseded", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "TERMINATED", rectStroke: "#DC2626" },
        w2: { opacity: 1, header: "#0F766E", title: "WORKER PID 19003 (LEASE #2)", l1: "Status: RECEIPT CACHE HIT", l2: "Key 780ac8cabfec09… matched!", l3: "Skipped duplicate refund → journal[1]", badgeBg: "#CCFBF1", badgeColor: "#0F766E", badge: "IDEMPOTENT RECEIPT HIT", rectStroke: "#0F766E" },
        bolts: [false, false],
        store: { header: "#0F766E", lease: "owner=PID 19003 · token=2 · ACTIVE", j1: "[0] LLM_PLAN: COMMITTED (PID 18996)", j2: "[1] issue_refund: COMMITTED (RECEIPT HIT)", idem: "HIT! 780ac8cabfec09… → REF-780AC8CABFEC", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Zero duplicate LLM spend" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  REF-780AC8CABFEC  $229", r2: "   [NO SECOND REFUND WRITTEN!]", r3: "", bg: "#CCFBF1", color: "#0F766E", status: "DUPLICATE $229 REFUND BLOCKED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 1, llm: 0, ledger: 0, handoff: 0 },
      },
      {
        badge: "STEP 6 · COMPLETED",
        badgeCls: "",
        caption: "PID 19003 executes Step 2 (LDG-D527A2C6696B), Step 3 (EML-09EC14991B21), and Step 4 (LLM_SUMMARY), marking C06 COMPLETED with 3 exact external effects and 0 duplicates.",
        footer: "DONE: C06 COMPLETED · PID 18996 → -9 → PID 19003 · 1 replay · 1 receipt hit · 0 duplicates · 0 wasted LLM calls.",
        w1: { header: "#64748B", title: "WORKER PID 18996 (DEAD -9)", l1: "Status: DEAD (exit -9)", l2: "Committed Step 0 + Step 1 receipt", l3: "Clean handoff verified", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "HANDOFF COMPLETE", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19003 (DONE)", l1: "Status: COMPLETED", l2: "Finished ledger + email + summary", l3: "Released lease #2 cleanly", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "RUN COMPLETED · 0 DUPS", rectStroke: "#15803D" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "released (run status = COMPLETED)", j1: "[0] PLAN · [1] REFUND(HIT) · [2] LEDGER", j2: "[3] EMAIL · [4] SUMMARY — ALL COMMITTED", idem: "3 deterministic SHA-256 receipts stored", apr: "Not required ($229.00 <= $250 threshold)" },
        llm: { calls: "LLM Calls Executed: 2 (Plan + Sum)", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Exact minimal 2 LLM calls total" },
        ledger: { count: "Physical Effects: 3 · Duplicates: 0", r1: "1. issue_refund   REF-780AC8CABFEC  $229", r2: "2. update_ledger  LDG-D527A2C6696B  $229", r3: "3. send_email     EML-09EC14991B21  $0", bg: "#DCFCE7", color: "#166534", status: "COMPLETED · 0 DUPLICATES VERIFIED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, llm: 1, ledger: 1, handoff: 0 },
      },
    ],
  },

  a09_double: {
    title: "SCENARIO A09 · DOUBLE SIGKILL · HUMAN APPROVAL PAUSE ($775 REFUND) + POST-TOOL CRASH",
    steps: [
      {
        badge: "STEP 1 · APPROVAL PAUSE",
        badgeCls: "amber",
        caption: "Worker PID 19222 commits Step 0 (LLM_PLAN) for A09 ($775.00 refund > $250 policy), writes PENDING approval_requests row, transitions run to WAITING_APPROVAL, and deletes its worker lease.",
        footer: "STATE: A09 paused in WAITING_APPROVAL · worker_leases deleted (worker free) · $775 refund blocked pending human review.",
        w1: { header: "#D97706", title: "WORKER PID 19222 (LEASE #1)", l1: "Status: RELEASED LEASE", l2: "Step 0 LLM_PLAN committed", l3: "Step 1 ($775) gated by policy >$250", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "PAUSED FOR HUMAN APPROVAL", rectStroke: "#D97706" },
        w2: { opacity: 0.32, header: "#475569", title: "WORKER PID 19229 (STANDBY)", l1: "Status: NOT SPAWNED", l2: "Will pick up after human approves", l3: "Zero workers blocked while waiting", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "STANDBY", rectStroke: "#0F172A" },
        bolts: [false, false],
        store: { header: "#D97706", lease: "released (0 workers locked while waiting)", j1: "[0] LLM_PLAN: COMMITTED (PID 19222)", j2: "[1] issue_refund: GATED ($775 > $250)", idem: "empty (0 side effects before approval)", apr: "PENDING · HIGH_VALUE_REFUND ($775.00)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Plan persisted before pause" },
        ledger: { count: "Physical Effects: 0 · Duplicates: 0", r1: "— 0 effects before human approval —", r2: "", r3: "", bg: "#FEF3C7", color: "#B45309", status: "GATED · ZERO UNAPPROVED WRITES" },
        arrows: { w1Store: 1, w2Store: 0, replay: 0, llm: 1, ledger: 0, handoff: 0 },
      },
      {
        badge: "STEP 2 · 1ST SIGKILL (-9)",
        badgeCls: "kill",
        caption: "1st kernel SIGKILL (-9) kills PID 19222 while A09 waits for human approval! Because Step 0 and approval_requests are durable in SQLite WAL, zero progress is lost.",
        footer: "CRASH #1: os.kill(19222, SIGKILL) → exit -9 · Approval row + Step 0 plan untouched in durable store.",
        w1: { header: "#DC2626", title: "WORKER PID 19222 (KILLED -9)", l1: "Status: DEAD (exit -9)", l2: "Killed during WAITING_APPROVAL", l3: "No lease held at kill time", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "1ST SIGKILL (-9) SURVIVED", rectStroke: "#DC2626" },
        w2: { opacity: 0.6, header: "#15803D", title: "WORKER PID 19229 (READY)", l1: "Operator calls POST /approve", l2: "Run transitions WAITING → PENDING", l3: "PID 19229 claims fresh lease", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "HUMAN APPROVED → RESUME", rectStroke: "#15803D" },
        bolts: [true, false],
        store: { header: "#15803D", lease: "none (re-queued PENDING on approve)", j1: "[0] LLM_PLAN: SURVIVED IN WAL", j2: "[1] issue_refund: APPROVED by ops-lead", idem: "empty (still 0 effects)", apr: "APPROVED · ops-lead@company.internal ($775)" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Baseline lost plan here (+875 tok)" },
        ledger: { count: "Physical Effects: 0 · Duplicates: 0", r1: "— approval persisted across kill —", r2: "", r3: "", bg: "#DCFCE7", color: "#166534", status: "APPROVAL SURVIVED 1ST KILL" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, llm: 0, ledger: 0, handoff: 1 },
      },
      {
        badge: "STEP 3 · 2ND SIGKILL (-9)",
        badgeCls: "kill",
        caption: "PID 19229 replays Step 0 (0 LLM tokens), executes approved $775 refund REF-69C7E9BDC90E, and gets hit with a 2ND SIGKILL (-9) right before committing step_journal[1]!",
        footer: "CRASH #2: os.kill(19229, SIGKILL) → exit -9 after REF-69C7E9BDC90E ($775) wrote receipt, before step_journal[1]!",
        w1: { header: "#64748B", title: "WORKER PID 19222 (DEAD -9)", l1: "Status: DEAD (Kill #1)", l2: "Committed Step 0 plan", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "KILL #1", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#DC2626", title: "WORKER PID 19229 (KILLED -9)", l1: "Status: DEAD (Kill #2, exit -9)", l2: "Replayed Step 0 + ran $775 refund", l3: "Killed BEFORE step_journal[1]!", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "2ND SIGKILL (-9) IN WINDOW", rectStroke: "#DC2626" },
        bolts: [false, true],
        store: { header: "#0F766E", lease: "owner=PID 19229 (DEAD) · orphaned", j1: "[0] LLM_PLAN: COMMITTED", j2: "[1] issue_refund: MISSING (Kill #2)", idem: "key=69c7e9bdc90eae… → REF-69C7E9BDC90E", apr: "APPROVED · immutable audit trail" },
        llm: { calls: "LLM Calls Executed: 1", wasted: "Wasted LLM Calls: 0 (0 tok)", wastedColor: "#15803D", note: "Still 0 wasted LLM calls after 2 kills!" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  REF-69C7E9BDC90E  $775", r2: "   executed_by_pid=19229 (before kill)", r3: "", bg: "#FEF3C7", color: "#B45309", status: "$775 SENT · RECEIPT PROTECTED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 0, llm: 0, ledger: 1, handoff: 0 },
      },
      {
        badge: "STEP 4 · PID 19230 FINISHES",
        badgeCls: "",
        caption: "Third OS worker PID 19230 reclaims the lease, replays Step 0 (2nd replay!), hits cached receipt REF-69C7E9BDC90E (0 duplicate $775 refunds!), and completes A09 cleanly.",
        footer: "DONE: A09 COMPLETED · PID 19222 → -9 → 19229 → -9 → 19230 · 2 replays · 1 receipt hit · 0 duplicate $775 refunds!",
        w1: { header: "#64748B", title: "PIDS 19222 & 19229 (DEAD -9)", l1: "2 real kernel SIGKILLs survived", l2: "Both fenced out on reclaim", l3: "Zero lost journaled work", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "2X SIGKILL RECOVERED", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#15803D", title: "WORKER PID 19230 (COMPLETED)", l1: "Status: COMPLETED", l2: "Replayed Step 0 + HIT REF-69C7E9BDC90E", l3: "Committed ledger + email + summary", badgeBg: "#DCFCE7", badgeColor: "#166534", badge: "0 DUPLICATE $775 REFUNDS", rectStroke: "#15803D" },
        bolts: [false, false],
        store: { header: "#15803D", lease: "released (run status = COMPLETED)", j1: "[0] PLAN(2x REPLAY) · [1] REFUND(HIT)", j2: "[2] LEDGER · [3] EMAIL · [4] SUMMARY", idem: "HIT! 69c7e9bdc90eae… blocked 2nd $775", apr: "APPROVED · complete audit record" },
        llm: { calls: "LLM Calls Executed: 2 (Plan + Sum)", wasted: "Wasted LLM Calls: 0 (Baseline: 2 / 1,751 tok)", wastedColor: "#15803D", note: "1,751 tokens saved vs baseline" },
        ledger: { count: "Physical Effects: 3 · Duplicates: 0", r1: "1. issue_refund   REF-69C7E9BDC90E  $775", r2: "2. update_ledger  LDG-4409D5B4CA2B  $775", r3: "3. send_email     EML-C13B4BF42F5C  $0", bg: "#DCFCE7", color: "#166534", status: "COMPLETED · 0 DUPLICATES VERIFIED" },
        arrows: { w1Store: 0, w2Store: 1, replay: 1, llm: 1, ledger: 1, handoff: 0 },
      },
    ],
  },

  c06_baseline: {
    title: "BASELINE NON-DURABLE AGENT (C06) · IN-MEMORY CRASH → DUPLICATE $229 REFUND + WASTED TOKENS",
    steps: [
      {
        badge: "STEP 1 · IN-MEMORY RUN",
        badgeCls: "amber",
        caption: "Baseline Worker PID 18974 runs with NO step_journal and NO idempotency keys. It calls Qwen 2.5 72B (872 tokens) and issues $229.00 refund UNP-3078EA373FAC directly to the external ledger.",
        footer: "BASELINE: PID 18974 holds plan only in Python RAM · External refund UNP-3078EA373FAC ($229) already executed!",
        w1: { header: "#D97706", title: "BASELINE PID 18974 (RAM ONLY)", l1: "Status: RUNNING (NO WAL)", l2: "Plan stored ONLY in process heap", l3: "Fired unprotected refund ($229.00)", badgeBg: "#FEF3C7", badgeColor: "#B45309", badge: "NO CHECKPOINTS / NO KEYS", rectStroke: "#D97706" },
        w2: { opacity: 0.32, header: "#475569", title: "BASELINE PID 18980 (STANDBY)", l1: "Status: NOT SPAWNED", l2: "Will restart blindly from Step 0", l3: "Zero visibility into PID 18974", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "BLIND RETRY WORKER", rectStroke: "#0F172A" },
        bolts: [false, false],
        store: { header: "#64748B", lease: "NONE (no durable leases)", j1: "step_journal: DISABLED (RAM only)", j2: "All progress lives inside PID 18974", idem: "idempotent_effects: DISABLED (NULL key)", apr: "In-memory only" },
        llm: { calls: "LLM Calls Executed: 1 (872 tok)", wasted: "Wasted LLM Calls: 0 (so far)", wastedColor: "#B45309", note: "Plan will vanish if PID 18974 dies" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  UNP-3078EA373FAC  $229", r2: "   executed_by_pid=18974 (NO KEY)", r3: "", bg: "#FEF3C7", color: "#B45309", status: "1ST $229 REFUND CHARGED" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, llm: 1, ledger: 1, handoff: 0 },
      },
      {
        badge: "STEP 2 · SIGKILL -9",
        badgeCls: "kill",
        caption: "Kernel SIGKILL (-9) terminates PID 18974! Every in-memory variable—the LLM plan, step counter, and refund receipt UNP-3078EA373FAC—is permanently wiped.",
        footer: "CRASH: os.kill(18974, SIGKILL) → exit -9 · 100% of in-memory state lost, but $229 refund already left the building!",
        w1: { header: "#DC2626", title: "BASELINE PID 18974 (KILLED -9)", l1: "Status: DEAD (exit -9)", l2: "100% of Python heap destroyed!", l3: "UNP-3078EA373FAC forgotten", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "ALL IN-MEMORY STATE LOST", rectStroke: "#DC2626" },
        w2: { opacity: 0.75, header: "#DC2626", title: "BASELINE PID 18980 (RETRYING)", l1: "Status: RESTARTING STEP 0", l2: "No journal → must re-call Qwen 72B", l3: "No receipt → will refund AGAIN!", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "BLIND FULL RESTART", rectStroke: "#DC2626" },
        bolts: [true, false],
        store: { header: "#64748B", lease: "NONE", j1: "step_journal: EMPTY", j2: "Zero knowledge of prior Step 0 or 1", idem: "idempotent_effects: EMPTY", apr: "NONE" },
        llm: { calls: "LLM Calls Executed: 1 (LOST)", wasted: "Wasted LLM Calls: 1 (872 tok LOST!)", wastedColor: "#DC2626", note: "Must re-pay Step 0 LLM call" },
        ledger: { count: "Physical Effects: 1 · Duplicates: 0", r1: "1. issue_refund  UNP-3078EA373FAC  $229", r2: "   orphaned external charge!", r3: "", bg: "#FEE2E2", color: "#DC2626", status: "ORPHANED REFUND · RETRY INCOMING" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, llm: 0, ledger: 0, handoff: 1 },
      },
      {
        badge: "STEP 3 · DUPLICATE REFUND!",
        badgeCls: "kill",
        caption: "PID 18980 re-pays Qwen 2.5 72B (+872 wasted tokens) and fires a SECOND $229.00 refund (UNP-C0A0258DAA4F)! Customer gets double-refunded ($458 total) with 4 physical ledger rows instead of 3.",
        footer: "FAILURE: Baseline issued 2x $229.00 refunds (UNP-3078EA373FAC + UNP-C0A0258DAA4F) and wasted 872 LLM tokens!",
        w1: { header: "#64748B", title: "BASELINE PID 18974 (DEAD -9)", l1: "Issued 1st $229 refund before kill", l2: "Wasted 872 tokens", l3: "—", badgeBg: "#E2E8F0", badgeColor: "#1E293B", badge: "ATTEMPT #1 LOST", rectStroke: "#64748B" },
        w2: { opacity: 1, header: "#DC2626", title: "BASELINE PID 18980 (CORRUPTED)", l1: "Status: FINISHED WITH DUPLICATE", l2: "Re-ran LLM plan (+872 wasted tok)", l3: "Issued 2nd $229 refund UNP-C0A025…", badgeBg: "#FEE2E2", badgeColor: "#DC2626", badge: "+1 DUPLICATE $229 REFUND!", rectStroke: "#DC2626" },
        bolts: [false, false],
        store: { header: "#DC2626", lease: "NONE", j1: "step_journal: DISABLED", j2: "No replay · No dedup", idem: "NO IDEMPOTENCY KEY CHECK", apr: "NONE" },
        llm: { calls: "LLM Calls Executed: 3 (1 WASTED)", wasted: "Wasted LLM Calls: 1 (+872 tok)", wastedColor: "#DC2626", note: "Re-paid Step 0 planning call" },
        ledger: { count: "Physical Effects: 4 · Duplicates: 1", r1: "1. issue_refund UNP-3078EA373FAC $229", r2: "2. issue_refund UNP-C0A0258DAA4F $229 [DUP!]", r3: "3. update_ledger + 4. send_email", bg: "#FEE2E2", color: "#DC2626", status: "CRITICAL: DOUBLE $229 REFUND!" },
        arrows: { w1Store: 0, w2Store: 0, replay: 0, llm: 1, ledger: 1, handoff: 0 },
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

  // Arrows
  const arrowMap = [
    ["arr-w1-store", st.arrows.w1Store],
    ["arr-w2-store", st.arrows.w2Store],
    ["arr-store-w2-replay", st.arrows.replay],
    ["arr-store-llm", st.arrows.llm],
    ["arr-store-ledger", st.arrows.ledger],
    ["arr-handoff", st.arrows.handoff],
  ];
  arrowMap.forEach(([id, active]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.setAttribute("opacity", active ? "1" : "0.14");
    el.classList.toggle("svg-pulse-arrow", Boolean(active));
  });

  // Caption bar + dots
  const badge = document.getElementById("sim-step-badge");
  if (badge) {
    badge.textContent = st.badge;
    badge.className = `sim-step-badge ${st.badgeCls}`;
  }
  setText("sim-caption-text", st.caption);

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
  const btn = document.getElementById("sim-play-btn");
  if (btn) btn.textContent = "Pause";
  simTimer = window.setInterval(() => {
    const scenario = SIM_SCENARIOS[simScenarioKey];
    simStepIdx = (simStepIdx + 1) % scenario.steps.length;
    renderSimFrame();
  }, 2400);
}

function pauseSim() {
  if (simTimer) {
    window.clearInterval(simTimer);
    simTimer = null;
  }
  const btn = document.getElementById("sim-play-btn");
  if (btn) btn.textContent = "Play";
}

function stepSim() {
  pauseSim();
  const scenario = SIM_SCENARIOS[simScenarioKey];
  simStepIdx = (simStepIdx + 1) % scenario.steps.length;
  renderSimFrame();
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
 * HERO KPI HYDRATION (100% DERIVED FROM ./data/results.json)
 * ========================================================================= */
function hydrateKPIs(data) {
  if (!data || !data.comparison || !data.cohorts) return;
  const b = data.comparison.baseline;
  const d = data.comparison.durable;
  const c = data.cohorts;

  const baseRecoveryPct = Math.max(0, 100 - b.crash_lost_progress_rate_pct);
  const totalKills = c.total_real_sigkills_durable + c.total_real_sigkills_baseline;
  const recoveredRuns = c.total_crash_injected_runs - d.lost_progress_runs;

  setText("kpi-recovery", `${baseRecoveryPct.toFixed(0)}% → ${d.crash_recovery_rate_pct.toFixed(0)}%`);
  setText(
    "kpi-recovery-sub",
    `${recoveredRuns}/${c.total_crash_injected_runs} killed durable runs resumed · ${totalKills} real -9 kills (${c.total_real_sigkills_durable}/arm)`
  );

  setText("kpi-dups", `${b.duplicate_side_effects} → ${d.duplicate_side_effects}`);
  setText(
    "kpi-dups-sub",
    `${d.replayed_steps_total} replayed checkpoints · ${d.idempotent_receipt_hits_total} idempotent receipt hits`
  );

  setText("kpi-wasted", `${b.wasted_llm_steps} → ${d.wasted_llm_steps}`);
  setText(
    "kpi-wasted-sub",
    `${b.wasted_llm_tokens.toLocaleString()} → ${d.wasted_llm_tokens.toLocaleString()} wasted journaled tok · post-commit barriers`
  );

  setText("kpi-ckpt", `${d.checkpoint_overhead_p50_ms.toFixed(2)} ms`);
  setText(
    "kpi-ckpt-sub",
    `${d.checkpoint_overhead_mean_ms.toFixed(2)} ms mean / ${d.checkpoint_overhead_p95_ms.toFixed(2)} ms p95 · ${d.checkpoint_writes_total} SQLite WAL writes`
  );
}

/* =========================================================================
 * §03 CRASH-RECOVERY WORKBENCH (30 REAL TRACES FROM ./data/traces.json)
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
      return `Kernel os.kill(PID ${ev.worker_pid || det.killed_pid}, SIGKILL) terminated process with exit_code=${det.exit_code ?? -9} at barrier "${det.crash_point || ""}".`;
    case "STEP_COMMITTED":
      return `Committed step[${ev.step_index}] ${det.step_name || det.step_type || ""} (${det.status || "COMMITTED"}${det.idempotent_receipt_hit ? ", RECEIPT HIT" : ""}) in ${det.checkpoint_ms ?? 0} ms pre-commit.`;
    case "STEP_REPLAYED":
      return `Replayed committed step[${ev.step_index}] ${det.step_name || det.step_type || ""} from original PID ${det.original_pid ?? "?"}${det.saved_llm_tokens ? ` — saved ${det.saved_llm_tokens} LLM tokens` : ""}.`;
    case "TOOL_EFFECT_EXECUTED":
      return `Executed ${det.tool_name || "tool"} → ${det.external_ref || ""} ($${Number(det.amount_usd || 0).toFixed(2)}) with SHA-256 key ${String(det.idempotency_key || "").slice(0, 14)}….`;
    case "IDEMPOTENT_RECEIPT_HIT":
      return `Idempotency cache hit for ${det.tool_name || "tool"} → returned immutable receipt ${det.external_ref || ""} (original PID ${det.original_pid ?? "?"}); duplicate prevented.`;
    case "APPROVAL_REQUESTED":
      return `Paused in WAITING_APPROVAL for ${det.action_name || "action"} (${det.risk_reason || "policy"}, $${Number(det.amount_usd || 0).toFixed(2)}) and released worker lease.`;
    case "APPROVAL_DECIDED":
      return `Human reviewer "${det.decided_by || "reviewer"}" marked approval ${det.decision || ""}: ${det.note || ""}`;
    case "RUN_COMPLETED":
      return `Run reached terminal COMPLETED status and released lease cleanly.`;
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
      <span class="mono" style="font-size:0.68rem;font-weight:700;text-transform:uppercase;color:var(--ink-muted);">OS Process Handoff:</span>
      ${chunks.join(" ")}
    </div>
  `;
}

function renderLedgerRows(rows, markDuplicates) {
  if (!rows || rows.length === 0) {
    return `<tr><td colspan="4" class="mono" style="color:var(--ink-muted);">0 external effects (clean rejection / no side effects)</td></tr>`;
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
          This trace was generated by the local <code>/demo/sigkill-replay</code> endpoint, which runs only the durable worker arm. Select any of the 30 recorded benchmark runs (<code>N01–A10</code>) to inspect a true side-by-side Baseline vs. Durable comparison.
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
          Baseline External Effect Ledger (${bLedger.length} row${bLedger.length === 1 ? "" : "s"} · ${bDupCount} dup${bDupCount === 1 ? "" : "s"})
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
            <div class="kv-k">Checkpoint Writes</div>
            <div class="kv-v">${Number(d.checkpoint_writes ?? (d.step_journal || []).length)} WAL commits</div>
          </div>
          <div class="kv-box">
            <div class="kv-k">Approval Gate</div>
            <div class="kv-v">${d.approval_required ? escapeHtml(d.approval_decision || "GATED") : "Not required"}</div>
          </div>
        </div>
        <div class="mono" style="font-size:0.68rem;font-weight:700;text-transform:uppercase;color:var(--ink-muted);margin:0.55rem 0 0.35rem;">
          Durable External Effect Ledger (${dLedger.length} row${dLedger.length === 1 ? "" : "s"} · ${dDupCount} dup${dDupCount === 1 ? "" : "s"})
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
          <tr><th class="num">#</th><th>Type</th><th>Step Name</th><th class="num">PID</th><th>Status / Recovery</th><th>SHA-256 Key</th><th class="num">Pre-Commit</th></tr>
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
 * §04 BENCHMARK BARS & CLICKABLE 30-RUN TABLE (ALL DERIVED FROM JSON)
 * ========================================================================= */
function renderBenchmarkSection(data) {
  if (!data || !data.comparison || !data.workflows) return;
  const b = data.comparison.baseline;
  const d = data.comparison.durable;
  const c = data.cohorts;
  const wfs = data.workflows;

  const baseRecPct = Math.max(0, 100 - b.crash_lost_progress_rate_pct);
  const tokSavePct = b.total_tokens > 0 ? ((1 - d.total_tokens / b.total_tokens) * 100).toFixed(1) : "0.0";

  const headlineEl = document.getElementById("headline-bars");
  if (headlineEl) {
    headlineEl.innerHTML = `
      <div class="bar-row">
        <div class="bar-meta"><span>Zero-Loss Runs Without Step-0 Reset (${c.total} runs)</span><span class="mono">${b.zero_loss_completion_rate_pct.toFixed(1)}% → ${d.workflow_completion_rate_pct.toFixed(1)}%</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-base" style="width:${b.zero_loss_completion_rate_pct}%;">Baseline ${b.zero_loss_completion_rate_pct.toFixed(1)}% (${c.total - b.lost_progress_runs}/${c.total} unkilled)</div></div>
        <div class="bar-track"><div class="bar-fill bar-up" style="width:${d.workflow_completion_rate_pct}%;">Durable Runtime ${d.workflow_completion_rate_pct.toFixed(1)}% (${c.total}/${c.total})</div></div>
      </div>
      <div class="bar-row">
        <div class="bar-meta"><span>Crash Recovery Without Lost Progress (${c.total_crash_injected_runs} killed runs)</span><span class="mono">${baseRecPct.toFixed(1)}% → ${d.crash_recovery_rate_pct.toFixed(1)}%</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-fail" style="width:100%;">Baseline: ${b.lost_progress_runs}/${c.total_crash_injected_runs} lost RAM state (0% recovered)</div></div>
        <div class="bar-track"><div class="bar-fill bar-up" style="width:${d.crash_recovery_rate_pct}%;">Durable: ${c.total_crash_injected_runs - d.lost_progress_runs}/${c.total_crash_injected_runs} resumed cleanly (${d.crash_recovery_rate_pct.toFixed(1)}%)</div></div>
      </div>
      <div class="bar-row">
        <div class="bar-meta"><span>Duplicate External Side Effects (Simulated Gateway)</span><span class="mono" style="color:var(--accent-dark);">${b.duplicate_side_effects} → ${d.duplicate_side_effects} (-100%)</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-fail" style="width:100%;">Baseline: ${b.duplicate_side_effects} duplicates across ${d.idempotent_receipt_hits_total} window kills</div></div>
        <div class="bar-track"><div class="bar-fill bar-teal" style="width:100%;">Durable: ${d.duplicate_side_effects} duplicates (${d.idempotent_receipt_hits_total} receipt hits)</div></div>
      </div>
      <div class="bar-row">
        <div class="bar-meta"><span>Wasted Re-Executed Committed LLM Steps</span><span class="mono" style="color:var(--accent-dark);">${b.wasted_llm_steps} → ${d.wasted_llm_steps}</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-amber" style="width:100%;">Baseline: ${b.wasted_llm_steps} wasted steps (${b.wasted_llm_tokens.toLocaleString()} tok)</div></div>
        <div class="bar-track"><div class="bar-fill bar-up" style="width:100%;">Durable: ${d.wasted_llm_steps} wasted at tested barriers (${d.replayed_steps_total} replays)</div></div>
      </div>
      <div class="bar-row" style="margin-bottom:0;">
        <div class="bar-meta"><span>Total Live Tokens (Prompt + Completion)</span><span class="mono">${b.total_tokens.toLocaleString()} → ${d.total_tokens.toLocaleString()} (-${tokSavePct}%)</span></div>
        <div class="bar-track" style="margin-bottom:4px;"><div class="bar-fill bar-base" style="width:100%;">Baseline: ${b.total_tokens.toLocaleString()} tok ($${b.total_cost_usd.toFixed(6)})</div></div>
        <div class="bar-track"><div class="bar-fill bar-up" style="width:${((d.total_tokens / b.total_tokens) * 100).toFixed(1)}%;">Durable: ${d.total_tokens.toLocaleString()} tok ($${d.total_cost_usd.toFixed(6)})</div></div>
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
              <span class="mono">${okCount}/${sub.length} clean · ${kills} kills</span>
            </div>
            <div class="bar-track" style="margin-bottom:4px;">
              <div class="bar-fill ${cd.barCls}" style="width:${pct}%;">${pct.toFixed(0)}% Clean · Dups ${bDups}→${dDups} · ${replays} replays · ${idem} receipt hits</div>
            </div>
            <div class="mono" style="font-size:0.67rem;color:var(--ink-muted);">
              Baseline wasted ${bWasted} LLM step${bWasted === 1 ? "" : "s"} &amp; ${bDups} dup${bDups === 1 ? "" : "s"} · Durable: ${dDups} dup${dDups === 1 ? "" : "s"}, ${dWasted} wasted committed steps
            </div>
          </div>
        `;
      })
      .join("");
  }

  // Update dynamic filter counts (accurately 15 killed!)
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
    return JSON.stringify(w).toLowerCase().includes(q);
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
 * OPTIONAL LOCAL FASTAPI DEMO (SILENTLY GATED ON ./health PROBE)
 * ========================================================================= */
async function probeLocalBackend() {
  try {
    const res = await fetch("./health", { method: "GET" });
    if (!res.ok) return;
    const h = await res.json();
    if (h && h.status === "ok") {
      const demoBar = document.getElementById("local-demo-bar");
      if (demoBar) demoBar.style.display = "flex";
      const pill = document.getElementById("runtime-pill");
      if (pill) {
        pill.innerHTML = `<span class="pulse-dot"></span> FastAPI Local (${escapeHtml(h.backend)}) · Live OS SIGKILL Demo Ready`;
      }
    }
  } catch {
    // Static CloudFront S3 / GitHub Pages mode: keep demo bar hidden cleanly.
  }
}

async function triggerLocalSigkillDemo() {
  const btn = document.getElementById("btn-live-demo");
  const sel = document.getElementById("demo-crash-select");
  if (!btn || !sel) return;
  const crashPoint = sel.value;
  btn.disabled = true;
  btn.textContent = "Spawning OS Worker & Sending SIGKILL (-9)…";
  try {
    const res = await fetch(`./demo/sigkill-replay?crash_point=${encodeURIComponent(crashPoint)}`, {
      method: "POST",
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} while running local SIGKILL demo`);
    }
    const detail = await res.json();
    const demoRec = {
      workflow_id: detail.run.workflow_id,
      category: "crash",
      workflow_type: detail.run.workflow_type,
      order_id: detail.run.input_data.order_id,
      amount_usd: detail.run.input_data.amount_usd,
      scenario_note: `Live local OS SIGKILL (-9) demo @ ${crashPoint}`,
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
    showLoadError(`Local SIGKILL demo error: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Trigger Real OS SIGKILL (-9)";
  }
}

/* =========================================================================
 * BOOTSTRAP
 * ========================================================================= */
async function init() {
  // Bind static UI controls
  document.getElementById("theme-toggle")?.addEventListener("click", toggleTheme);
  document.getElementById("tab-flow")?.addEventListener("click", () => switchArchTab("flow"));
  document.getElementById("tab-excal")?.addEventListener("click", () => switchArchTab("excal"));
  document.getElementById("btn-zoom-out")?.addEventListener("click", () => zoomDiagram(-0.15, false));
  document.getElementById("zoom-pct")?.addEventListener("click", () => zoomDiagram(0, true));
  document.getElementById("btn-zoom-in")?.addEventListener("click", () => zoomDiagram(0.15, false));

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

  // Initial SVG frame (auto-play only if user does not prefer reduced motion)
  renderSimFrame();

  // Probe optional local FastAPI backend in parallel with static JSON loads
  probeLocalBackend();

  try {
    const [benchRes, tracesRes] = await Promise.all([
      fetch("./data/results.json"),
      fetch("./data/traces.json"),
    ]);
    if (!benchRes.ok) throw new Error(`Failed to load ./data/results.json (HTTP ${benchRes.status})`);
    if (!tracesRes.ok) throw new Error(`Failed to load ./data/traces.json (HTTP ${tracesRes.status})`);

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
    showLoadError(
      `Could not hydrate static benchmark snapshots (${err.message}). Ensure ./data/results.json and ./data/traces.json are served alongside index.html.`
    );
  }
}

init();
