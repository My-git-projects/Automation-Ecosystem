/* Automation-Ecosystem test bench client.
   Vanilla JS, no build step, no CDN. Uses the existing API routes unchanged;
   /api/system/status is optional (pills show "not reported" without it). */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const state = {
    config: null,
    live: null,
    lastSelection: null,
    issues: new Map(),
    logCounts: { all: 0, PASS: 0, WARN: 0, FAIL: 0 },
    systemRoute: true,
    system: null,
  };
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const COLORS = () => ({ passed: css('--emerald'), failed: css('--rose'), skipped: css('--amber'), track: css('--raised') });

  // ---------------------------------------------------------- helpers
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function fmtDuration(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '–';
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–');
  const daysAgo = (iso) => {
    const d = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
    return Number.isFinite(d) ? (d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`) : '';
  };
  const statusPill = (s) => `<span class="status-pill ${esc(s)}">${esc(s)}</span>`;
  const toolLabel = (id) => (state.config && state.config.tools[id] ? state.config.tools[id].label : id);
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  function ratioBar(p = 0, f = 0, s = 0) {
    const t = p + f + s;
    if (!t) return '<div class="ratio"></div>';
    return `<div class="ratio" aria-hidden="true"><span class="r-pass" style="width:${(p / t) * 100}%"></span><span class="r-fail" style="width:${(f / t) * 100}%"></span><span class="r-skip" style="width:${(s / t) * 100}%"></span></div>`;
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.error || `Request failed (${res.status})`); e.status = res.status; throw e; }
    return body;
  }

  // ---------------------------------------------------------- routing (hash names kept for compatibility)
  const SCREENS = ['overview', 'configure', 'monitor', 'results'];
  function show(screen) {
    if (!SCREENS.includes(screen)) screen = 'overview';
    for (const s of SCREENS) $(`#screen-${s}`).hidden = s !== screen;
    document.querySelectorAll('.tabs a').forEach((a) => {
      if (a.dataset.screen === screen) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    if (screen === 'overview') loadOverview();
    if (screen === 'configure') refreshPreview();
    if (screen === 'results') loadHistory();
  }
  window.addEventListener('hashchange', () => show(location.hash.slice(1)));

  // ---------------------------------------------------------- top-bar status pills
  function setPill(id, cls, value, title) {
    const el = $(id);
    el.className = `pill ${cls}`;
    el.querySelector('.pill-v').textContent = value;
    if (title) el.title = title;
  }

  function renderLockPill() {
    const runLocked = state.live && state.live.status === 'running';
    const sys = state.system;
    const wb = sys ? sys.lock.workbook : null;
    const pending = sys ? sys.lock.pendingRotations : 0;
    if (runLocked) setPill('#pill-lock', 'live', 'Run active', 'Runner is locked while a run is in progress.');
    else if (wb === 'locked') setPill('#pill-lock', 'warn', 'Workbook open', 'The credential workbook is open in another program. Rotations are kept as pending until it closes.');
    else if (pending) setPill('#pill-lock', 'warn', `${pending} pending`, 'Credential rotations waiting to be written to the workbook.');
    else setPill('#pill-lock', 'ok', 'Free', `Runner free. Workbook: ${wb || 'not checked'}.`);
  }

  async function loadSystemStatus() {
    if (!state.systemRoute) return;
    try {
      const s = await api('/api/system/status');
      state.system = s;
      setPill('#pill-branch', s.branch ? 'info' : '', s.branch || 'unknown', 'Current git branch');
      setPill('#pill-appium', s.appium.state === 'ok' ? 'ok' : 'bad', s.appium.state === 'ok' ? 'Running' : 'Stopped', `Appium ${s.appium.label}`);
      setPill('#pill-adb', s.adb.state === 'ok' ? 'ok' : s.adb.state === 'idle' ? 'warn' : 'bad', s.adb.label,
        s.adb.devices.length ? `Connected: ${s.adb.devices.join(', ')}` : 'No Android device or emulator connected');
      renderLockPill();
      if (!$('#screen-overview').hidden) renderHandoff();
    } catch (err) {
      if (err.status === 404) {
        state.systemRoute = false;
        const t = 'Status route not mounted (see server/system-status.js).';
        ['#pill-branch', '#pill-appium', '#pill-adb'].forEach((id) => setPill(id, '', 'n/a', t));
        renderLockPill();
      }
    }
  }

  // ---------------------------------------------------------- overview
  let overviewData = null;

  async function loadOverview() {
    try {
      const [ov, hist] = await Promise.all([api('/api/overview'), api('/api/history')]);
      overviewData = { ...ov, history: hist.rows };
      renderOverview();
    } catch (err) {
      $('#kpi-total').textContent = '!';
      $('#kpi-total-foot').textContent = err.message;
    }
  }

  function renderOverview() {
    const { stats, recentScenarios, history } = overviewData;

    // KPIs
    $('#kpi-total').textContent = stats.totalRunsAllTime;
    $('#kpi-total-foot').textContent = `${plural(stats.runs, 'run')} in the last ${stats.windowDays} days · ${plural(stats.failedRuns, 'failed run')}`;
    const ct = stats.caseTotals;
    $('#kpi-rate').textContent = stats.passRate === null ? '–' : `${stats.passRate}%`;
    $('#kpi-rate-bar').outerHTML = `<div id="kpi-rate-bar">${ratioBar(ct.passed, ct.failed, ct.skipped)}</div>`;
    $('#kpi-rate-foot').textContent = `${ct.passed} passed · ${ct.failed} failed · ${ct.skipped} skipped (cases, ${stats.windowDays} days)`;
    const recent = history.slice(0, 12).reverse();
    $('#kpi-ticks').innerHTML = recent.length
      ? recent.map((r) => `<a href="#results" class="${esc(r.status)}" title="${esc(`${fmtDate(r.startedAt)} · ${r.suiteName} · ${r.status}`)}" aria-label="${esc(r.status)} run"></a>`).join('')
      : '<span class="empty">No runs yet</span>';
    const last = history[0];
    $('#kpi-ticks-foot').innerHTML = last ? `Latest: ${statusPill(last.status)} ${esc(daysAgo(last.startedAt))}` : 'Runs appear here as they finish.';

    // Launch context
    const r = stats.lastRun;
    if (r && !state.lastSelection) state.lastSelection = { projectId: r.projectId, suiteId: r.suiteId, tool: r.tool, caseIds: [] };
    $('#launch-context').textContent = r
      ? `Opens the runner with your last selection: ${r.projectName} / ${r.suiteName} with ${toolLabel(r.tool)}.`
      : 'Opens the runner so you can choose a project, suite and tool.';

    // Most recently integrated
    $('#ov-recent-meta').textContent = recentScenarios.length ? plural(recentScenarios.length, 'scenario') : '';
    $('#ov-recent').innerHTML = recentScenarios.length ? recentScenarios.map((c, i) => {
      const fresh = (Date.now() - Date.parse(c.addedAt)) / 86400000 <= 3;
      return `<li>
        <div><span class="sc-name">${esc(c.name)}</span>${c.negative ? '<span class="tag neg">negative</span>' : ''}
          <span class="sc-meta">${esc(c.projectName)} / ${esc(c.suiteName)}</span></div>
        <div class="sc-right">
          <span class="sc-date">${fresh ? '<span class="sc-new">New · </span>' : ''}${esc(c.addedAt)}</span>
          <button class="load-btn" data-load="${i}" title="Load this scenario into the runner">Load</button>
        </div></li>`;
    }).join('') : '<li class="empty">Add an "addedAt" date to cases in ecosystem.config.json to list them here.</li>';

    // Latest run
    if (r) {
      $('#ov-last-meta').textContent = fmtDate(r.finishedAt);
      const delta = Number.isFinite(r.actualSec) && Number.isFinite(r.estimatedSec) ? r.actualSec - r.estimatedSec : null;
      $('#ov-last-run').innerHTML = `
        <div class="lr-top"><div><div class="lr-title">${esc(r.projectName)} / ${esc(r.suiteName)}</div>
          <div class="lr-sub">${esc(toolLabel(r.tool))} · <span class="mono">${esc(r.runId)}</span></div></div>${statusPill(r.status)}</div>
        <div class="lr-stats">
          <div class="p"><b>${r.passed}</b><span>Passed</span></div>
          <div class="f"><b>${r.failed}</b><span>Failed</span></div>
          <div class="s"><b>${r.skipped}</b><span>Skipped</span></div>
          <div><b>${fmtDuration(r.actualSec)}</b><span>${delta === null ? 'Duration' : `${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${fmtDuration(Math.abs(delta))} vs est.`}</span></div>
        </div>
        ${ratioBar(r.passed, r.failed, r.skipped)}
        <div class="lr-foot"><span>${r.issueCount ? plural(r.issueCount, 'issue') + ' detected' : 'No issues detected'}</span>
          ${r.reportUrl ? `<a href="${esc(r.reportUrl)}">Excel report</a>` : ''}</div>`;
    } else {
      $('#ov-last-meta').textContent = '';
      $('#ov-last-run').innerHTML = '<p class="empty">No runs yet. Slide to start automation to record the first one.</p>';
    }
    renderHandoff();
  }

  function renderHandoff() {
    const el = $('#ov-handoff');
    const h = state.system && state.system.handoff;
    if (!h) {
      el.innerHTML = state.systemRoute ? '<p class="empty">Reading HANDOFF.md…</p>' : '<p class="empty">Handoff summary appears when the status route is mounted.</p>';
      return;
    }
    el.innerHTML = `
      <h3>Handoff${h.lastUpdated ? ` · ${esc(h.lastUpdated)}` : ''}${h.lastAgent ? ` · ${esc(h.lastAgent)}` : ''}</h3>
      ${h.latestSection ? `<p>Latest entry: ${esc(h.latestSection)}</p>` : ''}
      ${h.openItems && h.openItems.length ? `<ul>${h.openItems.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}
      ${!h.openItems?.length && h.nextStep ? `<p>Next step: ${esc(h.nextStep)}</p>` : ''}`;
  }

  $('#ov-recent').addEventListener('click', (e) => {
    const i = e.target.dataset.load;
    if (i === undefined || !overviewData) return;
    const c = overviewData.recentScenarios[Number(i)];
    loadSelection({ projectId: c.projectId, suiteId: c.suiteId, caseIds: [c.caseId], tool: state.lastSelection && state.lastSelection.tool });
    location.hash = 'configure';
  });

  // ---------------------------------------------------------- slide to start
  function launch() {
    if (state.live && state.live.status === 'running') { location.hash = 'monitor'; return; }
    if (state.lastSelection) loadSelection(state.lastSelection);
    location.hash = 'configure';
    setTimeout(() => $('#btn-run').focus(), 50);
  }

  (function initSlider() {
    const track = $('#launch-slide');
    const knob = $('#slide-knob');
    const fill = $('#slide-fill');
    let startX = 0, dx = 0, max = 0, dragging = false, moved = false;
    const setPos = (x) => { knob.style.transform = `translateX(${x}px)`; fill.style.width = `${x + 64}px`; };
    const reset = () => { track.classList.add('snap'); setPos(0); setTimeout(() => track.classList.remove('snap', 'done'), 260); };

    knob.addEventListener('pointerdown', (e) => {
      dragging = true; moved = false; startX = e.clientX; dx = 0;
      max = track.clientWidth - knob.offsetWidth - 10;
      track.classList.add('dragging'); track.classList.remove('snap');
      knob.setPointerCapture(e.pointerId);
    });
    knob.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      dx = Math.max(0, Math.min(max, e.clientX - startX));
      if (dx > 4) moved = true;
      setPos(dx);
    });
    const end = () => {
      if (!dragging) return;
      dragging = false; track.classList.remove('dragging');
      if (!moved || dx >= max * 0.85) {
        track.classList.add('snap', 'done'); setPos(max || track.clientWidth - 64);
        setTimeout(() => { launch(); reset(); }, 220);
      } else reset();
    };
    knob.addEventListener('pointerup', end);
    knob.addEventListener('pointercancel', () => { dragging = false; reset(); });
    // A plain click anywhere on the track, or Enter/Space, also launches.
    track.addEventListener('click', (e) => { if (!knob.contains(e.target)) launch(); });
    track.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); launch(); } });
  })();

  // ---------------------------------------------------------- runner
  const sel = { projectId: null, suiteId: null, tool: null };
  const project = () => state.config.projects.find((p) => p.id === sel.projectId);
  const suite = () => (project() ? project().suites.find((s) => s.id === sel.suiteId) : null);
  const checkedCases = () => [...document.querySelectorAll('#sel-cases input:checked')].map((i) => i.value);
  const TOOL_HINT = { playwright: 'Web', appium: 'Android', both: 'Web + Android', k6: 'Load' };

  function fillProjects(preferred) {
    const ps = state.config.projects;
    $('#sel-project').innerHTML = ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    sel.projectId = preferred && ps.some((p) => p.id === preferred) ? preferred : (ps[0] ? ps[0].id : null);
    $('#sel-project').value = sel.projectId || '';
  }
  function fillSuites(preferred) {
    const ss = project() ? project().suites : [];
    $('#sel-suite').innerHTML = ss.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
    sel.suiteId = preferred && ss.some((s) => s.id === preferred) ? preferred : (ss[0] ? ss[0].id : null);
    $('#sel-suite').value = sel.suiteId || '';
  }
  function fillToolsAndCases(preferredTool, caseIds) {
    const s = suite();
    const allowed = s ? s.allowedTools : [];
    if (preferredTool && allowed.includes(preferredTool)) sel.tool = preferredTool;
    if (!allowed.includes(sel.tool)) sel.tool = allowed[0] || null;
    $('#sel-tools').innerHTML = Object.entries(state.config.tools).map(([id, t]) => {
      const ok = allowed.includes(id);
      return `<label class="${ok ? '' : 'disabled'}" title="${ok ? '' : 'Not available for this suite'}">
        <input type="radio" name="tool" value="${esc(id)}" ${ok ? '' : 'disabled'} ${sel.tool === id ? 'checked' : ''}>
        ${esc(t.label)}<small>${esc(TOOL_HINT[id] || '')}</small></label>`;
    }).join('');
    const only = caseIds && caseIds.length ? new Set(caseIds) : null;
    $('#sel-cases').innerHTML = s && s.cases.length ? s.cases.map((c) => `
      <label class="${only && only.has(c.id) ? 'flash' : ''}"><input type="checkbox" value="${esc(c.id)}" ${!only || only.has(c.id) ? 'checked' : ''}>
      <span>${esc(c.name)}${c.negative ? '<span class="tag neg">negative</span>' : ''}</span></label>`).join('')
      : '<p class="empty" style="padding:.7rem">This suite lists no cases; the whole suite will run.</p>';
    if (only) setTimeout(() => document.querySelectorAll('#sel-cases .flash').forEach((l) => l.classList.remove('flash')), 1600);
    updateCaseCount();
    refreshPreview();
    loadCredentialStatus();
  }
  function updateCaseCount() {
    const s = suite();
    const total = s ? s.cases.length : 0;
    const n = checkedCases().length;
    $('#case-count').textContent = total ? `${n} of ${total} selected` : '';
    $('#btn-toggle-cases').textContent = n ? 'Clear all' : 'Select all';
  }

  /** Pre-select project/suite/tool/cases (used by Start automation and Load). */
  function loadSelection(s) {
    if (!state.config || !s) return;
    fillProjects(s.projectId);
    fillSuites(s.suiteId);
    fillToolsAndCases(s.tool, s.caseIds);
  }

  $('#sel-project').addEventListener('change', (e) => { sel.projectId = e.target.value; fillSuites(); fillToolsAndCases(); });
  $('#sel-suite').addEventListener('change', (e) => { sel.suiteId = e.target.value; fillToolsAndCases(); });
  $('#sel-tools').addEventListener('change', (e) => { if (e.target.name === 'tool') { sel.tool = e.target.value; refreshPreview(); } });
  $('#sel-cases').addEventListener('change', () => { updateCaseCount(); refreshPreview(); });
  $('#btn-toggle-cases').addEventListener('click', () => {
    const boxes = [...document.querySelectorAll('#sel-cases input')];
    const anyChecked = boxes.some((b) => b.checked);
    boxes.forEach((b) => { b.checked = !anyChecked; });
    updateCaseCount();
    refreshPreview();
  });
  document.querySelectorAll('input[name="pie-mode"]').forEach((r) => r.addEventListener('change', refreshPreview));

  function selectionQuery() {
    const s = suite();
    const ids = checkedCases();
    const all = s && ids.length === s.cases.length;
    return new URLSearchParams({ projectId: sel.projectId || '', suiteId: sel.suiteId || '', tool: sel.tool || '', caseIds: all ? '' : ids.join(',') });
  }

  let previewTimer;
  function refreshPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      if (!state.config || !sel.suiteId || !sel.tool) return;
      const s = suite();
      const noneChecked = s && s.cases.length && checkedCases().length === 0;
      const busy = state.live && state.live.status === 'running';
      $('#btn-run').disabled = noneChecked || busy;
      $('#run-error').textContent = noneChecked ? 'Select at least one test case.' : busy ? 'A run is in progress. Open Live Monitor to follow it.' : '';
      const mode = document.querySelector('input[name="pie-mode"]:checked').value;
      try {
        const q = selectionQuery();
        q.set('mode', mode);
        const { eta, breakdown } = await api(`/api/estimate?${q}`);
        renderEstimate(eta);
        drawPie(breakdown);
        $('#pie-scope').textContent = `${project().name} · ${s.name} · ${toolLabel(sel.tool)}`;
      } catch (err) {
        $('#eta-note').textContent = err.message;
      }
    }, 120);
  }

  function renderEstimate(eta) {
    $('#eta-value').textContent = fmtDuration(eta.etaSec);
    const basis = {
      'suite-history': 'Based on recent full-suite runs',
      'case-history': 'Based on past durations of these cases',
      mixed: 'Partly from history, partly from defaults',
      defaults: 'From config defaults (no history yet)',
    }[eta.basis] || '';
    $('#eta-note').textContent = `${plural(eta.caseCount, 'case')} · ${basis}`;
    const level = { low: 1, medium: 2, high: 3 }[eta.confidence] || 1;
    $('#eta-conf').innerHTML = `${[1, 2, 3].map((n) => `<i class="${n <= level ? 'on' : ''}"></i>`).join('')} ${esc(eta.confidence)} confidence`;
    $('#eta-parts').innerHTML = eta.parts.length > 1
      ? eta.parts.map((p) => `<li><span>${esc(toolLabel(p.tool))}</span><span>${fmtDuration(p.etaSec)}</span></li>`).join('') + (eta.parallel ? '<li><span>Runs in parallel</span><span>max</span></li>' : '')
      : '';
  }

  function drawPie(b) {
    const c = COLORS();
    const parts = [['passed', 'Passed'], ['failed', 'Failed'], ['skipped', 'Skipped']];
    const svg = $('#pie');
    if (!b.total) {
      svg.innerHTML = `<circle cx="60" cy="60" r="44" fill="none" stroke="${c.track}" stroke-width="20"/>
        <text x="60" y="64" text-anchor="middle" font-size="11" fill="${css('--muted')}">No history</text>`;
      $('#pie-legend').innerHTML = parts.map(([k, label]) => `<li><span class="sw" style="background:${c[k]};opacity:.35"></span>${label}<span class="n">0</span><span class="pct"></span></li>`).join('');
      $('#pie-note').textContent = 'Results appear here after the first run of this selection.';
      return;
    }
    const R = 44, C = 2 * Math.PI * R, GAP = b.total > 1 ? 1.5 : 0;
    let offset = 0;
    svg.innerHTML = `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${c.track}" stroke-width="20"/>` + parts.map(([k]) => {
      const len = (b[k] / b.total) * C;
      const seg = b[k] ? `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${c[k]}" stroke-width="20"
        stroke-dasharray="${Math.max(len - GAP, 0.01)} ${C - len + GAP}" stroke-dashoffset="${-offset}" transform="rotate(-90 60 60)"><title>${k}: ${b[k]}</title></circle>` : '';
      offset += len;
      return seg;
    }).join('') +
      `<text x="60" y="62" text-anchor="middle" font-size="22" font-weight="650" fill="${css('--ink')}">${Math.round((b.passed / b.total) * 100)}%</text>
       <text x="60" y="77" text-anchor="middle" font-size="9" fill="${css('--muted')}">passed</text>`;
    $('#pie-legend').innerHTML = parts.map(([k, label]) =>
      `<li><span class="sw" style="background:${c[k]}"></span>${label}<span class="n">${b[k]}</span><span class="pct">${Math.round((b[k] / b.total) * 100)}%</span></li>`).join('');
    $('#pie-note').textContent = b.mode === 'all'
      ? `Every case execution across ${plural(b.runsConsidered, 'run')}.`
      : `Latest result per case and tool, across ${plural(b.runsConsidered, 'run')}.`;
  }

  async function loadCredentialStatus() {
    if (!sel.projectId) return;
    const el = $('#cred-status');
    try {
      const c = await api(`/api/credentials/status?projectId=${encodeURIComponent(sel.projectId)}&suiteId=${encodeURIComponent(sel.suiteId || '')}`);
      const rotate = suite() && suite().rotatesCredential ? ' This suite rotates the password; the workbook updates only after the test confirms it.' : '';
      el.className = c.available ? 'cred' : 'cred warn';
      el.textContent = c.available
        ? `Credential: ${c.username} (${c.source}${c.lastChangedAt ? `, changed ${fmtDate(c.lastChangedAt)}` : ''}).${rotate}`
        : `Credential not loaded: ${c.message}`;
    } catch (err) {
      el.className = 'cred warn';
      el.textContent = err.message;
    }
  }

  $('#btn-run').addEventListener('click', async () => {
    $('#run-error').textContent = '';
    const q = selectionQuery();
    const body = { projectId: q.get('projectId'), suiteId: q.get('suiteId'), tool: q.get('tool'), caseIds: q.get('caseIds') ? q.get('caseIds').split(',') : [] };
    $('#btn-run').disabled = true;
    try {
      const snap = await api('/api/runs', { method: 'POST', body: JSON.stringify(body) });
      state.lastSelection = body;
      resetMonitor(snap);
      location.hash = 'monitor';
    } catch (err) {
      $('#run-error').textContent = err.message;
      $('#btn-run').disabled = false;
    }
  });

  // ---------------------------------------------------------- live monitor
  /** Console badge for a log line: PASS | WARN | FAIL | RUN | LOG. */
  function classify(l) {
    const m = l.message || '';
    if (l.level === 'system') {
      const exit = m.match(/exit code (-?\d+)/);
      if (exit) return exit[1] === '0' ? 'PASS' : 'FAIL';
      if (/not written|failed|error|stop requested/i.test(m)) return 'WARN';
      return m.startsWith('>') ? 'RUN' : 'LOG';
    }
    const failCount = m.match(/\b(\d+)\s+fail(?:ed|ing|ures?)\b/i);
    if (failCount) return Number(failCount[1]) > 0 ? 'FAIL' : 'PASS';
    if (l.level === 'error' || /(^|\s)(x|✘|✗|×)\s|\bfail(ed|ure)?\b|\berror\b|exception|\btimeout\b.*exceeded/i.test(m)) return 'FAIL';
    if (/\bwarn(ing)?\b|\bslow\b|\bretry|deprecat|took \d{4,}ms/i.test(m) || l.level === 'stderr') return 'WARN';
    if (/(^|\s)(ok|✓|✔)\s|\bpass(ed|ing)?\b/i.test(m)) return 'PASS';
    if (/^(running|starting|>)/i.test(m)) return 'RUN';
    return 'LOG';
  }

  function resetMonitor(snap) {
    state.live = snap;
    state.issues = new Map();
    state.logCounts = { all: 0, PASS: 0, WARN: 0, FAIL: 0 };
    $('#mon-log').innerHTML = '';
    $('#mon-issues').innerHTML = '';
    $('#mon-finished').hidden = true;
    $('#mon-fill').className = 'fill';
    updateLogCounts();
    (snap.logs || []).forEach(appendLog);
    (snap.issues || []).forEach(addIssue);
    renderIssues();
    renderMonitor(snap);
  }

  function renderMonitor(s) {
    const running = s && s.status === 'running';
    $('#nav-live').hidden = !running;
    $('#btn-stop').disabled = !running;
    renderLockPill();
    if (!s || s.status === 'idle' || !s.runId) {
      $('#mon-meta').innerHTML = '<span class="muted">No run in progress. Start one from the Runner.</span>';
      return;
    }
    $('#mon-fill').classList.toggle('running', running);
    $('#mon-meta').innerHTML = `
      <span class="badge ${running ? 'RUN' : esc(s.status)}">${running ? 'RUN' : esc(String(s.status).toUpperCase().slice(0, 4))}</span>
      <span><span class="k">Suite</span>${esc(s.projectName)} / ${esc(s.suiteName)}</span>
      <span><span class="k">Tool</span>${esc(s.toolLabel)}</span>
      <span><span class="k">Cases</span>${s.caseCount}</span>
      <span><span class="k">Started</span>${fmtDate(s.startedAt)}</span>
      <span class="muted mono">${esc(s.runId)}</span>`;
    updateClock(s);
  }

  function updateClock(t) {
    const live = state.live || {};
    const status = t.status || live.status;
    const done = status && status !== 'running';
    const progress = done ? (status === 'stopped' || status === 'error' ? (t.progress ?? live.progress ?? 0) : 1) : (t.progress || 0);
    const pct = Math.round(progress * 100);
    $('#mon-fill').style.width = `${pct}%`;
    $('#mon-track').setAttribute('aria-valuenow', String(pct));
    $('#mon-percent').textContent = `${pct}%`;
    $('#mon-elapsed').textContent = fmtDuration(t.elapsedSec ?? live.elapsedSec);

    const eta = live.etaSec;
    const elapsed = t.elapsedSec ?? live.elapsedSec ?? 0;
    const over = status === 'running' && Number.isFinite(eta) && elapsed > eta && !t.remainingSec;
    $('#mon-remaining').textContent = status === 'running' ? (over ? `+${fmtDuration(elapsed - eta)}` : fmtDuration(t.remainingSec)) : '0:00';
    $('#mon-remaining').classList.toggle('overrun', over);
    $('#mon-remaining-label').textContent = over ? 'Over estimate' : 'Remaining';

    const steps = t.steps || live.steps || [];
    const idx = t.stepIndex ?? live.stepIndex;
    $('#mon-steps').innerHTML = steps.length > 1 ? steps.map((st, i) => {
      const cls = status === 'running' && i === idx ? 'active' : st.exitCode !== null && st.exitCode !== undefined ? 'done' : '';
      return `<span style="width:${(st.weight * 100).toFixed(1)}%" class="${cls}">${esc(toolLabel(st.tool))}${st.exitCode !== null && st.exitCode !== undefined ? (st.exitCode === 0 ? ' ✓' : ' ✗') : ''}</span>`;
    }).join('') : '';
  }

  function updateLogCounts() {
    for (const k of Object.keys(state.logCounts)) $(`#c-${k}`).textContent = String(state.logCounts[k]);
  }

  function appendLog(l) {
    const box = $('#mon-log');
    const kind = classify(l);
    const row = document.createElement('div');
    row.className = `ln ${kind}`;
    const ts = new Date(l.ts).toLocaleTimeString([], { hour12: false });
    row.innerHTML = `<span class="ts">${ts}</span><span class="badge ${kind}">${kind === 'LOG' ? '·' : kind}</span><span class="src">${esc(l.source)}</span><span class="msg">${esc(l.message)}</span>`;
    box.appendChild(row);
    state.logCounts.all += 1;
    if (state.logCounts[kind] !== undefined) state.logCounts[kind] += 1;
    if (box.children.length > 3000) box.removeChild(box.firstChild); // keep the DOM light
    updateLogCounts();
    if ($('#log-follow').checked) box.scrollTop = box.scrollHeight;
  }

  $('#log-filter').addEventListener('change', (e) => {
    $('#mon-log').dataset.filter = e.target.value;
    if ($('#log-follow').checked) $('#mon-log').scrollTop = $('#mon-log').scrollHeight;
  });

  /** Group issues by label so repeated timeouts don't flood the panel. */
  function addIssue(i) {
    const key = `${i.severity}|${i.label || i.severity}`;
    const g = state.issues.get(key) || { label: i.label || i.severity, severity: i.severity, items: [] };
    g.items.push(i);
    state.issues.set(key, g);
  }

  function renderIssues() {
    const box = $('#mon-issues');
    const openKeys = new Set([...box.querySelectorAll('details[open]')].map((d) => d.dataset.key));
    const groups = [...state.issues.entries()].sort(([, a], [, b]) =>
      (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1) || b.items.length - a.items.length);
    box.innerHTML = groups.map(([key, g]) => {
      const latest = g.items[g.items.length - 1];
      return `<details class="issue ${esc(g.severity)}" data-key="${esc(key)}" ${openKeys.has(key) ? 'open' : ''}>
        <summary><span class="i-label">${esc(g.label)}</span><span class="i-count">×${g.items.length}</span>
          <span class="i-msg">${esc(latest.message)}</span></summary>
        <ol>${g.items.slice(-25).map((x) => `<li><span class="src">${esc(x.source || '')} ${new Date(x.ts).toLocaleTimeString([], { hour12: false })}</span> ${esc(x.message)}</li>`).join('')}</ol>
      </details>`;
    }).join('');
    let err = 0, warn = 0;
    for (const g of state.issues.values()) { if (g.severity === 'error') err += g.items.length; else warn += g.items.length; }
    $('#sev-error').textContent = `${err} error${err === 1 ? '' : 's'}`;
    $('#sev-warning').textContent = `${warn} warning${warn === 1 ? '' : 's'}`;
  }

  function renderFinished(s) {
    const sum = s.summary || {};
    const box = $('#mon-finished');
    box.hidden = false;
    $('#mon-fill').className = `fill ${s.status}`;
    box.innerHTML = `<h3>Run ${esc(s.status)}</h3>
      <p>${sum.passed ?? 0} passed, ${sum.failed ?? 0} failed, ${sum.skipped ?? 0} skipped in ${fmtDuration(s.elapsedSec)} (estimated ${fmtDuration(s.etaSec)}).</p>
      ${s.credential && s.credential.rotation ? `<p>Password rotation: ${esc(s.credential.rotation.note)}</p>` : ''}
      <div class="actions">${s.reportUrl ? `<a class="button" href="${esc(s.reportUrl)}">Excel report</a>` : ''}<a class="button" href="#results">Results sheet</a></div>`;
  }

  $('#btn-stop').addEventListener('click', async () => {
    $('#btn-stop').disabled = true;
    await api('/api/runs/current/stop', { method: 'POST' }).catch(() => {});
  });

  // ---------------------------------------------------------- live stream (unchanged event contract)
  function connect() {
    const es = new EventSource('/api/stream');
    const conn = (cls, text) => { $('#conn-state').className = `pill quiet ${cls}`; $('#conn-state').querySelector('.pill-v').textContent = text; };
    es.addEventListener('open', () => conn('ok', 'Live'));
    es.addEventListener('error', () => conn('warn', 'Reconnecting'));
    es.addEventListener('hello', (e) => {
      const s = JSON.parse(e.data);
      if (s.status !== 'idle') {
        api('/api/runs/current').then((full) => { resetMonitor(full); if (full.status !== 'running') renderFinished(full); });
      } else renderMonitor(s);
    });
    es.addEventListener('status', (e) => {
      const s = JSON.parse(e.data);
      if (!state.live || state.live.runId !== s.runId) resetMonitor(s);
      else { state.live = { ...state.live, ...s }; renderMonitor(state.live); }
    });
    es.addEventListener('log', (e) => { const l = JSON.parse(e.data); if (state.live && l.runId === state.live.runId) appendLog(l); });
    let issueTimer;
    es.addEventListener('issue', (e) => {
      const i = JSON.parse(e.data);
      if (!state.live || i.runId !== state.live.runId) return;
      addIssue(i);
      clearTimeout(issueTimer);
      issueTimer = setTimeout(renderIssues, 150); // batch bursts
    });
    es.addEventListener('tick', (e) => {
      const t = JSON.parse(e.data);
      if (state.live && t.runId === state.live.runId) { state.live = { ...state.live, ...t }; updateClock(t); }
    });
    es.addEventListener('finished', (e) => {
      const s = JSON.parse(e.data);
      state.live = { ...state.live, ...s, logs: [] };
      renderIssues();
      renderMonitor(state.live);
      updateClock(s);
      renderFinished(s);
      refreshPreview();
      if (!$('#screen-overview').hidden) loadOverview();
    });
  }

  // ---------------------------------------------------------- results sheet
  function filterParams() {
    const fd = new FormData($('#res-filters'));
    const p = new URLSearchParams();
    for (const [k, v] of fd.entries()) if (v) p.set(k, v);
    return p;
  }

  function deltaCell(est, act) {
    if (!Number.isFinite(est) || !Number.isFinite(act)) return '';
    const d = act - est;
    const pct = est ? Math.round((d / est) * 100) : 0;
    const cls = Math.abs(pct) < 10 ? 'flat' : d > 0 ? 'slow' : 'fast';
    return `<span class="delta ${cls}">${d > 0 ? '+' : d < 0 ? '−' : '±'}${fmtDuration(Math.abs(d))} (${pct > 0 ? '+' : ''}${pct}%)</span>`;
  }

  let historyTimer;
  async function loadHistory() {
    const p = filterParams();
    $('#btn-export-csv').href = `/api/export?format=csv&${p}`;
    $('#btn-export-xlsx').href = `/api/export?format=xlsx&${p}`;
    try {
      const { rows } = await api(`/api/history?${p}`);
      $('#res-count').textContent = `${plural(rows.length, 'run')}${[...p.keys()].length ? ' match these filters' : ''}`;
      $('#res-rows').innerHTML = rows.length ? rows.map((r) => `
        <tr>
          <td>${fmtDate(r.startedAt)}<span class="small mono">${esc(r.runId)}</span></td>
          <td>${esc(r.projectName)}<span class="small">${esc(r.suiteName)}</span></td>
          <td>${esc(toolLabel(r.tool))}</td>
          <td>${statusPill(r.status)}</td>
          <td><div class="res-cell">${ratioBar(r.passed, r.failed, r.skipped)}
            <div class="res-nums"><span class="p">${r.passed} pass</span><span class="f">${r.failed} fail</span><span class="s">${r.skipped} skip</span></div></div></td>
          <td class="num">${fmtDuration(r.estimatedSec)} → ${fmtDuration(r.actualSec)}${deltaCell(r.estimatedSec, r.actualSec)}</td>
          <td class="num"><span class="issue-count ${r.issueCount ? '' : 'zero'}" title="${plural(r.issueCount, 'issue')}">${r.issueCount || '0'}</span></td>
          <td>${r.reportUrl ? `<a href="${esc(r.reportUrl)}">Excel</a>` : `<button class="link" data-report="${esc(r.runId)}">Create report</button>`}</td>
        </tr>`).join('')
        : '<tr><td colspan="8" class="empty">No runs match these filters. Clear a filter or start a run from the Runner.</td></tr>';
    } catch (err) {
      $('#res-rows').innerHTML = `<tr><td colspan="8" class="error-text">${esc(err.message)}</td></tr>`;
    }
  }
  $('#res-filters').addEventListener('input', () => { clearTimeout(historyTimer); historyTimer = setTimeout(loadHistory, 200); });
  $('#res-filters').addEventListener('submit', (e) => e.preventDefault());
  $('#res-rows').addEventListener('click', async (e) => {
    const id = e.target.dataset.report;
    if (!id) return;
    e.target.textContent = 'Creating…';
    try {
      const r = await api(`/api/runs/${encodeURIComponent(id)}/report`, { method: 'POST' });
      e.target.outerHTML = `<a href="${esc(r.reportUrl)}">Excel</a>`;
    } catch (err) {
      e.target.textContent = err.message;
    }
  });

  // ---------------------------------------------------------- boot
  (async () => {
    try {
      state.config = await api('/api/config');
    } catch (err) {
      document.querySelector('main').innerHTML = `<p class="error-text">Could not load configuration: ${esc(err.message)}</p>`;
      return;
    }
    if (state.config.warnings.length) {
      const b = $('#config-warnings');
      b.hidden = false;
      b.innerHTML = `<strong>Config warnings:</strong> ${state.config.warnings.map(esc).join(' · ')}`;
    }
    $('#f-project').insertAdjacentHTML('beforeend', state.config.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join(''));
    $('#f-tool').insertAdjacentHTML('beforeend', Object.entries(state.config.tools).map(([id, t]) => `<option value="${esc(id)}">${esc(t.label)}</option>`).join(''));
    fillProjects();
    fillSuites();
    fillToolsAndCases();
    connect();
    loadSystemStatus();
    setInterval(loadSystemStatus, 15000);
    show(location.hash.slice(1) || 'overview');
  })();
})();
