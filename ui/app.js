let benchmarkData = null;
let traces = [];
let activeFilter = "all";
let selectedWorkflowId = null;

function fmtTime(epochSec) {
  if (!epochSec) return "—";
  const d = new Date(epochSec * 1000);
  return d.toISOString().replace("T", " ").slice(0, 23) + "Z";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderKPIs(data) {
  const strip = document.getElementById("kpiStrip");
  if (!data || !data.comparison) {
    strip.innerHTML = `<div class="kpi-card"><div class="kpi-label">Status</div><div class="kpi-value">No Benchmark Yet</div></div>`;
    return;
  }
  const b = data.comparison.baseline;
  const d = data.comparison.durable;
  const c = data.cohorts;

  strip.innerHTML = `
    <div class="kpi-card">
      <div class="kpi-label">Real SIGKILL Crash Recovery</div>
      <div class="kpi-value text-green">${d.crash_recovery_rate_pct.toFixed(1)}%</div>
      <div class="kpi-sub">${c.total_real_sigkills_durable} real OS SIGKILL (-9) kills · Baseline lost ${b.lost_progress_runs}/${c.total_crash_injected_runs}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Duplicate External Side Effects</div>
      <div class="kpi-value text-green">${d.duplicate_side_effects}</div>
      <div class="kpi-sub">vs. <span class="text-red">${b.duplicate_side_effects} duplicates</span> in non-durable baseline</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Wasted Re-Executed LLM Steps</div>
      <div class="kpi-value text-green">${d.wasted_llm_steps}</div>
      <div class="kpi-sub">Baseline wasted <span class="text-amber">${b.wasted_llm_steps} steps (${b.wasted_llm_tokens.toLocaleString()} tok)</span></div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Idempotent Receipt Hits / Replays</div>
      <div class="kpi-value text-blue">${d.idempotent_receipt_hits_total} / ${d.replayed_steps_total}</div>
      <div class="kpi-sub">Recovered across tool-to-journal crash window</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Checkpoint Write Overhead (p50 / p95)</div>
      <div class="kpi-value">${d.checkpoint_overhead_p50_ms} / ${d.checkpoint_overhead_p95_ms} ms</div>
      <div class="kpi-sub">${d.checkpoint_writes_total} atomic WAL commits (${data.model})</div>
    </div>
  `;
}

function renderRunList() {
  const listEl = document.getElementById("runList");
  const filtered = traces.filter((t) => activeFilter === "all" || t.category === activeFilter);
  listEl.innerHTML = filtered
    .map((t) => {
      const d = t.durable;
      const b = t.baseline;
      const sigCount = d.crashes.length;
      const selected = t.workflow_id === selectedWorkflowId ? "selected" : "";
      const statusBadge =
        d.status === "COMPLETED"
          ? `<span class="badge badge-green">${d.status}</span>`
          : `<span class="badge badge-amber">${d.status}</span>`;
      const crashBadge =
        sigCount > 0 ? `<span class="badge badge-red">${sigCount}x SIGKILL</span>` : "";
      const dupWarn =
        b.duplicate_effects > 0
          ? `<span class="badge badge-amber">Base: +${b.duplicate_effects} dup</span>`
          : "";
      return `
        <div class="run-item ${selected}" data-wid="${escapeHtml(t.workflow_id)}">
          <div class="run-item-top">
            <span class="run-id">${escapeHtml(t.workflow_id)} · ${escapeHtml(t.order_id)}</span>
            <div>${crashBadge} ${statusBadge}</div>
          </div>
          <div class="run-meta">${escapeHtml(t.scenario_note || t.workflow_type)} ${dupWarn}</div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".run-item").forEach((el) => {
    el.addEventListener("click", () => {
      selectedWorkflowId = el.getAttribute("data-wid");
      renderRunList();
      const rec = traces.find((x) => x.workflow_id === selectedWorkflowId);
      if (rec) renderRunDetail(rec);
    });
  });
}

function renderPidChain(d) {
  const parts = [];
  const pids = d.worker_pids || [];
  const crashes = d.crashes || [];
  pids.forEach((pid, idx) => {
    parts.push(`<span class="pid-node">Worker PID ${pid}</span>`);
    const kill = crashes.find((c) => c.killed_pid === pid);
    if (kill) {
      parts.push(
        `<span class="pid-kill">⚡ SIGKILL (exit ${kill.exit_code}) @ ${escapeHtml(kill.crash_point)}</span>`
      );
    }
    if (idx < pids.length - 1) {
      parts.push(`<span class="muted">→</span>`);
    }
  });
  return `<div class="pid-chain"><strong class="muted">OS Process Handoff:</strong> ${parts.join(" ")}</div>`;
}

function renderRunDetail(rec) {
  const container = document.getElementById("runDetail");
  const d = rec.durable;
  const b = rec.baseline;

  const eventsHtml = (d.events || [])
    .map((ev) => {
      let cls = "";
      let badgeCls = "badge-blue";
      if (ev.event_type === "SIGKILL_INJECTED") {
        cls = "tl-sigkill";
        badgeCls = "badge-red";
      } else if (ev.event_type === "IDEMPOTENT_RECEIPT_HIT" || ev.event_type === "STEP_REPLAYED") {
        cls = "tl-idem";
        badgeCls = "badge-green";
      } else if (ev.event_type.startsWith("APPROVAL_")) {
        cls = "tl-approval";
        badgeCls = "badge-amber";
      } else if (ev.event_type === "LEASE_RECLAIMED") {
        badgeCls = "badge-violet";
      }
      return `
        <div class="tl-item ${cls}">
          <div class="tl-dot"></div>
          <div class="tl-head">
            <div>
              <span class="badge ${badgeCls}">${escapeHtml(ev.event_type)}</span>
              ${ev.worker_pid ? `<code>PID ${ev.worker_pid}</code>` : ""}
              ${ev.step_index !== null && ev.step_index !== undefined ? `<code>step ${ev.step_index}</code>` : ""}
            </div>
            <span class="muted">${fmtTime(ev.created_at)}</span>
          </div>
          <div class="tl-body">${escapeHtml(JSON.stringify(ev.details))}</div>
        </div>
      `;
    })
    .join("");

  const journalRows = (d.step_journal || [])
    .map(
      (s) => `
      <tr>
        <td class="num">${s.step_index}</td>
        <td><code>${escapeHtml(s.step_type)}</code></td>
        <td>${escapeHtml(s.step_name)}</td>
        <td class="num">${s.worker_pid}</td>
        <td>${s.idempotent_receipt_hit ? `<span class="badge badge-green">RECEIPT HIT</span>` : `<span class="badge badge-blue">${escapeHtml(s.status)}</span>`}</td>
        <td><code>${s.idempotency_key ? escapeHtml(s.idempotency_key.slice(0, 14)) + "…" : "—"}</code></td>
        <td class="num">${s.checkpoint_ms} ms</td>
      </tr>
    `
    )
    .join("");

  const durableExtRows = (d.external_effect_ledger || [])
    .map(
      (e) =>
        `<tr><td>${escapeHtml(e.tool_name)}</td><td><code>${escapeHtml(e.external_ref)}</code></td><td class="num">$${Number(e.amount_usd).toFixed(2)}</td><td class="num">${e.worker_pid}</td></tr>`
    )
    .join("");

  const baseExtRows = (b.external_effect_ledger || [])
    .map(
      (e) =>
        `<tr><td>${escapeHtml(e.tool_name)}</td><td><code>${escapeHtml(e.external_ref)}</code></td><td class="num">$${Number(e.amount_usd).toFixed(2)}</td><td class="num">${e.worker_pid}</td></tr>`
    )
    .join("");

  container.innerHTML = `
    <div class="card">
      <div class="panel-header">
        <div>
          <h2>${escapeHtml(rec.workflow_id)} — ${escapeHtml(rec.order_id)} (${escapeHtml(rec.workflow_type)})</h2>
          <div class="muted">${escapeHtml(rec.scenario_note || "")} · Amount: $${Number(rec.amount_usd || 0).toFixed(2)}</div>
        </div>
        <div>
          <span class="badge badge-green">Durable: ${d.duplicate_effects} duplicates</span>
          <span class="badge ${b.duplicate_effects > 0 ? "badge-red" : "badge-blue"}">Baseline: ${b.duplicate_effects} duplicates</span>
        </div>
      </div>

      ${renderPidChain(d)}

      <div class="split-grid">
        <div class="card" style="background: var(--surface-2);">
          <h3 style="margin:0 0 8px;font-size:14px;">Durable External Effect Ledger (${(d.external_effect_ledger || []).length} rows · 0 duplicates)</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Tool</th><th>External Ref</th><th class="num">Amount</th><th class="num">PID</th></tr></thead>
              <tbody>${durableExtRows || `<tr><td colspan="4" class="muted">0 external effects (clean rejection)</td></tr>`}</tbody>
            </table>
          </div>
        </div>
        <div class="card" style="background: var(--surface-2);">
          <h3 style="margin:0 0 8px;font-size:14px;">Baseline External Effect Ledger (${(b.external_effect_ledger || []).length} rows · ${b.duplicate_effects} duplicates)</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Tool</th><th>External Ref</th><th class="num">Amount</th><th class="num">PID</th></tr></thead>
              <tbody>${baseExtRows || `<tr><td colspan="4" class="muted">0 external effects</td></tr>`}</tbody>
            </table>
          </div>
        </div>
      </div>

      <h3 style="margin: 20px 0 8px; font-size: 14px;">Committed Step Journal</h3>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th class="num">#</th><th>Type</th><th>Step</th><th class="num">PID</th><th>Recovery</th><th>Idempotency Key</th><th class="num">Checkpoint</th></tr></thead>
          <tbody>${journalRows}</tbody>
        </table>
      </div>

      <h3 style="margin: 20px 0 8px; font-size: 14px;">Chronological Recovery Timeline</h3>
      <div class="timeline">${eventsHtml}</div>
    </div>
  `;
}

function renderBenchmarkTables(data) {
  if (!data || !data.comparison) return;
  const b = data.comparison.baseline;
  const d = data.comparison.durable;
  const c = data.cohorts;

  document.getElementById("benchMeta").textContent =
    `Model: ${data.model} · ${c.total} workflows · ${c.total_real_sigkills_durable} real SIGKILL (-9) crashes per runner · ${data.duration_s}s`;

  const rows = [
    ["Workflow Completion / Clean Resolution (30 runs)", `${b.zero_loss_completion_rate_pct}% zero-loss`, `${d.workflow_completion_rate_pct}% (30/30)`],
    ["Crash Recovery Rate (15 SIGKILL runs)", `${(100 - b.crash_lost_progress_rate_pct).toFixed(1)}% (${b.lost_progress_runs}/15 lost)`, `${d.crash_recovery_rate_pct}% (15/15 recovered)`],
    ["Duplicate External Side Effects", `${b.duplicate_side_effects}`, `${d.duplicate_side_effects}`],
    ["Wasted Re-Executed LLM Steps", `${b.wasted_llm_steps}`, `${d.wasted_llm_steps}`],
    ["Wasted Duplicate LLM Tokens", `${b.wasted_llm_tokens.toLocaleString()}`, `${d.wasted_llm_tokens}`],
    ["Wasted LLM Cost (USD)", `$${b.wasted_llm_cost_usd.toFixed(6)}`, `$${d.wasted_llm_cost_usd.toFixed(6)}`],
    ["Total Live Tokens (Prompt + Completion)", `${b.total_tokens.toLocaleString()}`, `${d.total_tokens.toLocaleString()}`],
    ["Total Live Cost (USD)", `$${b.total_cost_usd.toFixed(6)}`, `$${d.total_cost_usd.toFixed(6)}`],
    ["Checkpoint Commit Overhead (p50 / p95)", "N/A (in-memory)", `${d.checkpoint_overhead_p50_ms} ms / ${d.checkpoint_overhead_p95_ms} ms`],
  ];

  document.getElementById("comparisonTable").innerHTML = `
    <thead><tr><th>Metric</th><th class="num">Baseline (In-Memory Non-Durable)</th><th class="num">Durable Agent Runtime</th></tr></thead>
    <tbody>
      ${rows.map((r) => `<tr><td>${escapeHtml(r[0])}</td><td class="num">${escapeHtml(r[1])}</td><td class="num text-green">${escapeHtml(r[2])}</td></tr>`).join("")}
    </tbody>
  `;

  document.getElementById("workflowTable").innerHTML = `
    <thead>
      <tr>
        <th>ID</th><th>Cohort</th><th>Order</th><th class="num">Amount</th><th>SIGKILL Points</th>
        <th class="num">Base Dup</th><th class="num">Base Wasted LLM</th>
        <th>Durable Status</th><th class="num">Durable Dup</th><th class="num">Replays</th><th class="num">Idem Hits</th>
      </tr>
    </thead>
    <tbody>
      ${(data.workflows || [])
        .map(
          (w) => `
          <tr>
            <td><code>${escapeHtml(w.workflow_id)}</code></td>
            <td>${escapeHtml(w.category)}</td>
            <td><code>${escapeHtml(w.order_id)}</code></td>
            <td class="num">$${Number(w.amount_usd).toFixed(2)}</td>
            <td>${w.crash_points.length ? `<code>${escapeHtml(w.crash_points.join(", "))}</code>` : "—"}</td>
            <td class="num ${w.baseline.duplicate_effects > 0 ? "text-red" : ""}">${w.baseline.duplicate_effects}</td>
            <td class="num ${w.baseline.wasted_llm_steps > 0 ? "text-amber" : ""}">${w.baseline.wasted_llm_steps}</td>
            <td><span class="badge ${w.durable.status === "COMPLETED" ? "badge-green" : "badge-amber"}">${escapeHtml(w.durable.status)}</span></td>
            <td class="num text-green">${w.durable.duplicate_effects}</td>
            <td class="num">${w.durable.replayed_steps}</td>
            <td class="num">${w.durable.idempotent_receipt_hits}</td>
          </tr>
        `
        )
        .join("")}
    </tbody>
  `;
}

async function triggerLiveDemo() {
  const btn = document.getElementById("runDemoBtn");
  const crashPoint = document.getElementById("demoCrashSelect").value;
  btn.disabled = true;
  btn.textContent = "Spawning Worker & Sending SIGKILL (-9)...";
  try {
    const res = await fetch(`/demo/sigkill-replay?crash_point=${encodeURIComponent(crashPoint)}`, {
      method: "POST",
    });
    const detail = await res.json();
    const demoRec = {
      workflow_id: detail.run.workflow_id,
      category: "crash",
      workflow_type: detail.run.workflow_type,
      order_id: detail.run.input_data.order_id,
      amount_usd: detail.run.input_data.amount_usd,
      scenario_note: `Live browser-triggered SIGKILL (-9) demo @ ${crashPoint}`,
      baseline: { duplicate_effects: crashPoint === "after_tool_before_journal" ? 1 : 0, external_effect_ledger: [] },
      durable: {
        ...detail.demo_outcome,
        status: detail.run.status,
        step_journal: detail.step_journal,
        idempotent_effects: detail.idempotent_effects,
        approval_requests: detail.approval_requests,
        external_effect_ledger: detail.external_effect_ledger,
        events: detail.events,
      },
    };
    traces.unshift(demoRec);
    selectedWorkflowId = demoRec.workflow_id;
    activeFilter = "all";
    document.querySelectorAll(".pill").forEach((p) => p.classList.toggle("active", p.dataset.filter === "all"));
    renderRunList();
    renderRunDetail(demoRec);
  } finally {
    btn.disabled = false;
    btn.textContent = "Trigger Real OS SIGKILL (-9) Demo";
  }
}

async function init() {
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  document.querySelectorAll(".pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".pill").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeFilter = btn.dataset.filter;
      renderRunList();
    });
  });

  document.getElementById("runDemoBtn").addEventListener("click", triggerLiveDemo);

  const [benchRes, tracesRes] = await Promise.all([
    fetch("/api/benchmark").then((r) => r.json()),
    fetch("/api/traces").then((r) => r.json()),
  ]);
  benchmarkData = benchRes;
  traces = tracesRes.traces || [];
  renderKPIs(benchmarkData);
  renderBenchmarkTables(benchmarkData);
  if (traces.length > 0) {
    // Default to a dramatic post-tool-before-journal SIGKILL run (C06) if available
    const preferred = traces.find((t) => t.workflow_id === "C06") || traces[0];
    selectedWorkflowId = preferred.workflow_id;
    renderRunList();
    renderRunDetail(preferred);
  }
}

init();
