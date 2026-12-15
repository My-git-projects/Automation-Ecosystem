/* Automation-Ecosystem test bench client.
   Vanilla JS, no build step, no CDN. Uses the existing API routes unchanged;
   /api/system/status is optional (pills show "not reported" without it). */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const state = {
    config: null,
    user: null,
    live: null,
    lastSelection: null,
    issues: new Map(),
    logCounts: { all: 0, PASS: 0, WARN: 0, FAIL: 0 },
    systemRoute: true,
    system: null,
    screen: null,
    visited: new Set(),
  };
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const COLORS = () => ({ passed: css('--emerald'), failed: css('--rose'), skipped: css('--amber'), track: css('--raised') });

  /* Stage 3 gate: a 401 from any API means the session is gone — go to
     login (preserving this view in ?next=), UNLESS a run is in progress:
     the server renews expired sessions mid-run (server/auth.js), and the
     UI must never yank the user out while a run is live. */
  const _fetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const res = await _fetch(input, init);
    if (res.status === 401) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const isAuthCall = String(url).includes('/api/auth/');
      const runRunning = !!(state.live && state.live.status === 'running');
      if (!isAuthCall && !runRunning && !location.pathname.includes('login.html')) {
        location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
      }
    }
    return res;
  };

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
  const SCREENS = ['overview', 'configure', 'monitor', 'results', 'triage'];
  function show(screen, force = false) {
    if (!SCREENS.includes(screen)) screen = 'overview';
    if (state.screen === screen && !force) return;
    state.screen = screen;
    for (const s of SCREENS) $(`#screen-${s}`).hidden = s !== screen;
    const activeScreen = $(`#screen-${screen}`);
    activeScreen.classList.remove('screen-enter');
    void activeScreen.offsetWidth;
    activeScreen.classList.add('screen-enter');
    document.querySelectorAll('.tabs a').forEach((a) => {
      if (a.dataset.screen === screen) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    // On narrow phones the tab row scrolls sideways: keep the active tab in view.
    const tabs = document.querySelector('.tabs');
    const active = tabs.querySelector('[aria-current="page"]');
    if (active && tabs.scrollWidth > tabs.clientWidth) {
      const tr = tabs.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      if (ar.left < tr.left || ar.right > tr.right) tabs.scrollTo({ left: Math.max(0, tabs.scrollLeft + ar.left - tr.left - 8), behavior: 'smooth' });
    }
    if (screen === 'overview' && (!state.visited.has(screen) || force)) loadOverview();
    if (screen === 'configure') {
      const projectChanged = sel.projectId !== ($('#hdr-project').value || null);
      if (projectChanged) syncRunnerProject($('#hdr-project').value);
      if (!state.visited.has(screen) || force) {
        if (!projectChanged) loadRunnerContext();
        refreshPreview();
      }
    }
    if (screen === 'results' && (!state.visited.has(screen) || force)) {
      $('#f-project').value = $('#hdr-project').value;
      loadHistory();
    }
    if (screen === 'triage' && (!state.visited.has(screen) || force)) loadAiTriage();
    state.visited.add(screen);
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
    else setPill('#pill-lock', 'ok', 'Idle', `No test run is active. The runner is available. Workbook: ${wb || 'not checked'}.`);
  }

  async function loadSystemStatus() {
    if (!state.systemRoute) return;
    try {
      const s = await api('/api/system/status');
      state.system = s;
      setPill('#pill-appium', s.appium.state === 'ok' ? 'ok' : 'bad', s.appium.state === 'ok' ? 'Running' : 'Stopped', `Appium ${s.appium.label}`);
      setPill('#pill-adb', s.adb.state === 'ok' ? 'ok' : s.adb.state === 'idle' ? 'warn' : 'bad', s.adb.label,
        s.adb.devices.length ? `Connected: ${s.adb.devices.join(', ')}` : 'No Android device or emulator connected');
      renderLockPill();
      if (!$('#screen-overview').hidden) renderHandoff();
    } catch (err) {
      if (err.status === 404) {
        state.systemRoute = false;
        const t = 'Status route not mounted (see server/system-status.js).';
        ['#pill-appium', '#pill-adb'].forEach((id) => setPill(id, '', 'n/a', t));
        renderLockPill();
      }
    }
  }

  // ---------------------------------------------------------- app bar: greeting, clock, project, refresh
  const greeting = (d = new Date()) => {
    const h = d.getHours();
    return h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  };
  function tickClock() {
    const now = new Date();
    $('#hdr-greet').textContent = greeting(now);
    $('#hdr-time').textContent = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    $('#hdr-date').textContent = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    $('#ov-greeting').textContent = `${greeting(now)}${state.user ? ', ' + state.user : ''}.`;
  }
  $('#btn-refresh').addEventListener('click', () => {
    loadSystemStatus();
    show(location.hash.slice(1) || 'overview', true);
  });

  // ---------------------------------------------------------- sign-in chip (Stage 3 gate)
  (async () => {
    try {
      const r = await _fetch('/api/auth/me', { credentials: 'same-origin' });
      if (!r.ok) return;
      const me = await r.json().catch(() => ({}));
      if (!me.authenticated) return;
      state.user = me.username;
      tickClock(); // greeting picks up ", username" immediately
      $('#auth-user').textContent = me.username;
      $('#auth-chip').hidden = false;
      $('#btn-logout').hidden = false;
    } catch { /* offline or file:// — chip stays hidden */ }
  })();
  $('#btn-logout').addEventListener('click', async () => {
    try { await _fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* proceed to login anyway */ }
    location.href = '/login.html';
  });

  // ---------------------------------------------------------- overview
  const SHORT_TOOL = { playwright: 'Playwright', appium: 'Mobile', both: 'Both', k6: 'k6' };
  const overview = { all: [], rows: [], recentScenarios: [], details: new Map(), cycles: new Map(), token: 0, viewToken: 0 };

  function renderToolSegment() {
    const tools = [['', 'All tools'], ...Object.keys(state.config.tools).map((id) => [id, SHORT_TOOL[id] || toolLabel(id)])];
    $('#ov-tool').innerHTML = tools.map(([id, label], i) =>
      `<label title="${esc(id ? toolLabel(id) : 'All tools')}"><input type="radio" name="ov-tool" value="${esc(id)}" ${i === 0 ? 'checked' : ''}>${esc(label)}</label>`).join('');
  }

  function overviewParams() {
    const p = new URLSearchParams();
    const project = $('#hdr-project').value;
    const tool = (document.querySelector('input[name="ov-tool"]:checked') || {}).value || '';
    const days = Number($('#ov-period').value);
    const q = $('#ov-q').value.trim();
    if (project) p.set('projectId', project);
    if (tool) p.set('tool', tool);
    if (days) p.set('from', new Date(Date.now() - days * 86400000).toISOString().slice(0, 10));
    if (q) p.set('q', q);
    return p;
  }

  /** Initial / Retest / Rerun label per run, from the full history (oldest first). */
  function computeCycles(all) {
    const seen = new Map();
    const out = new Map();
    for (const r of [...all].reverse()) {
      const key = `${r.projectId}|${r.suiteId}|${r.tool}`;
      const prev = seen.get(key);
      out.set(r.runId, !prev ? 'initial' : ['failed', 'error'].includes(prev.status) ? 'retest' : 'rerun');
      seen.set(key, { status: r.status, n: (prev ? prev.n : 0) + 1 });
    }
    return out;
  }

  const BASE_TITLE = 'Automation-Ecosystem · Test analytics';
  function updateTabTitle(status, fromFinish = false) {
    if (status === 'running') { document.title = 'Automation-Ecosystem · Running…'; return; }
    if (fromFinish && document.hidden) { document.title = `🟢 ${BASE_TITLE}`; return; }
    document.title = BASE_TITLE;
  }
  const clearTabDot = () => { if (!document.hidden && document.title.startsWith('🟢 ')) document.title = BASE_TITLE; };
  document.addEventListener('visibilitychange', clearTabDot);
  window.addEventListener('focus', clearTabDot);

  function updateRunnerDot(recentScenarios) {
    const hasFresh = (recentScenarios || []).some((c) => c.addedAt && (Date.now() - Date.parse(c.addedAt)) / 86400000 <= 3);
    const projectIds = (state.config && state.config.projects ? state.config.projects.map((p) => p.id) : []);
    let hasNewProject = false;
    try {
      const prev = JSON.parse(localStorage.getItem('cc_known_projects') || 'null');
      if (Array.isArray(prev) && projectIds.some((id) => !prev.includes(id))) hasNewProject = true;
      else if (!prev && projectIds.length) localStorage.setItem('cc_known_projects', JSON.stringify(projectIds));
    } catch {}
    const showDot = hasFresh || hasNewProject;
    document.querySelectorAll('.runner-dot').forEach((el) => { el.hidden = !showDot; });
  }

  // ---------------------------------------------------------- AI Triage (Command Center tab)
  let triagePage = 0, triageAllCases = [], triageCurrentProject = 'automation-ecosystem';
  function shortCaseName(caseId) {
    let s = String(caseId || 'unknown case');
    s = s.replace(/^(chromium|firefox|webkit)-/, '').replace(/-spec-ts-/, ' ').replace(/-[a-f0-9]{6}$/, '');
    s = s.replace(/-spec-ts$/, '').replace(/^web-functional-/, '');
    return s.replace(/-/g, ' ').trim() || 'unknown case';
  }
  function renderTriageDetail(c) {
    const det = $('#triage-detail');
    if (!det) return;
    det.innerHTML = ''; det.classList.add('filled');
    const mk = (label, items) => { if (!items || !items.length) return; const ul = document.createElement('ul'); items.slice(0, 3).forEach((x) => { const li = document.createElement('li'); li.textContent = `${label}: ${x}`; ul.appendChild(li); }); det.appendChild(ul); };
    const h = document.createElement('h3'); h.textContent = `${c.classification || 'unknown'} (${c.confidence || ''}) · ${c.caseId}`; det.appendChild(h);
    const meta = document.createElement('p'); meta.className = 'section-meta'; meta.textContent = `Run ${c.runId || ''}${c.fromCache ? ' · verdict from cache' : ''}`; det.appendChild(meta);
    if (c.summary) { const p = document.createElement('p'); p.textContent = c.summary; det.appendChild(p); }
    mk('evidence', c.evidence); mk('likely', c.likelyCauses); mk('next', c.nextChecks);
    if (c.classification === 'script') {
      const a = document.createElement('a');
      a.className = 'button primary';
      a.href = `http://127.0.0.1:8770/?case=${encodeURIComponent(c.caseId)}&run=${encodeURIComponent(c.runId || '')}&project=${encodeURIComponent(triageCurrentProject)}`;
      a.target = '_blank'; a.rel = 'noopener';
      a.textContent = 'Open chatbot to continue triage & resolve →';
      a.title = 'Opens the assistant chatbot; there, ask to inspect/propose a patch for this case (confirmation-gated).';
      det.appendChild(a);
    } else {
      const n = document.createElement('p'); n.className = 'section-meta';
      n.textContent = c.classification === 'runtime' ? 'Runtime issue suspected; no test code will be changed.' : 'Investigation incomplete — refresh triage when Ollama responds.';
      det.appendChild(n);
    }
    det.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
  }

  function renderTriageCases() {
    const box = $('#triage-cases');
    if (!box) return;
    const groups = [];
    const byRun = new Map();
    triageAllCases.forEach((c) => {
      const key = c.runId || 'unknown run';
      if (!byRun.has(key)) { byRun.set(key, []); groups.push(key); }
      byRun.get(key).push(c);
    });
    const per = 5, pages = Math.max(1, Math.ceil(groups.length / per));
    if (triagePage > pages - 1) triagePage = pages - 1;
    if (triagePage < 0) triagePage = 0;
    box.innerHTML = '';
    const det0 = $('#triage-detail');
    if (det0) { det0.innerHTML = '<p class="section-meta">Select an issue under a run above to see its complete triage details here.</p>'; det0.classList.remove('filled'); }
    groups.slice(triagePage * per, triagePage * per + per).forEach((runId, gi) => {
      const issues = byRun.get(runId);
      const group = document.createElement('div'); group.className = 'run-group';
      const head = document.createElement('button');
      head.type = 'button'; head.className = 'run-head'; head.setAttribute('aria-expanded', String(gi === 0));
      head.setAttribute('aria-label', `Run ${runId}, ${issues.length} issue(s) detected. Activate to toggle the issue list.`);
      const runTitle = document.createElement('span'); runTitle.textContent = `Run ${runId}`;
      const runCount = document.createElement('span'); runCount.className = 'run-count'; runCount.textContent = `${issues.length} issue(s)`;
      head.append(runTitle, runCount);
      const body = document.createElement('ul'); body.className = 'issue-list'; body.hidden = gi !== 0;
      issues.forEach((c) => {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'issue-row';
        b.title = c.caseId || '';
        const cls = document.createElement('span');
        cls.className = 'issue-cls cls-' + (c.classification || 'unknown');
        cls.textContent = c.classification || 'unknown';
        const nm = document.createElement('span');
        nm.className = 'issue-name';
        nm.textContent = shortCaseName(c.caseId) + (c.fromCache ? ' · cached' : '');
        b.append(cls, nm);
        b.addEventListener('click', () => {
          box.querySelectorAll('.issue-row.selected').forEach((x) => x.classList.remove('selected'));
          b.classList.add('selected');
          renderTriageDetail(c);
        });
        li.appendChild(b); body.appendChild(li);
      });
      head.addEventListener('click', () => { body.hidden = !body.hidden; head.setAttribute('aria-expanded', String(!body.hidden)); });
      group.append(head, body);
      box.appendChild(group);
    });
    if (!groups.length) { const p = document.createElement('p'); p.textContent = 'No failed cases in this scope. Nothing to triage.'; box.appendChild(p); }
    const info = $('#triage-page-info'); if (info) info.textContent = `Page ${triagePage + 1} of ${pages} \u00b7 ${groups.length} run(s) \u00b7 ${triageAllCases.length} failure(s)`;
    const prev = $('#triage-prev'), next = $('#triage-next');
    if (prev) prev.disabled = triagePage <= 0;
    if (next) next.disabled = triagePage >= pages - 1;
    const badge = $('#triage-case-count'); if (badge) badge.textContent = triageAllCases.length;
  }

  function renderTriageStats(st, t) {
    const cc = st.classificationCounts || {};
    const distinct = st.distinct != null ? st.distinct : (t.failedCases || []).length;
    const total = (cc.script || 0) + (cc.runtime || 0) + (cc.unknown || 0) || distinct;
    const pct = (n) => (total ? Math.round((n / total) * 100) : 0);
    const cardsBox = $('#triage-cards'), graph = $('#triage-graph'), note = $('#triage-graph-note'), trend = $('#triage-trend'), healedList = $('#triage-healed'), healedCount = $('#triage-healed-count');
    if (cardsBox) {
      cardsBox.innerHTML = '';
      const card = (cls, label, num, foot) => { const a = document.createElement('article'); a.className = 'outcome ' + cls; const h = document.createElement('h3'); h.textContent = label; const n = document.createElement('div'); n.className = 'o-num'; n.textContent = num; const p = document.createElement('p'); p.textContent = foot; a.append(h, n, p); cardsBox.appendChild(a); };
      card('total', 'Distinct failures', distinct, 'fingerprints under triage');
      card('fail', 'Script errors', `${cc.script || 0} (${pct(cc.script || 0)}%)`, 'fixable in test code');
      card('pass', 'Runtime errors', `${cc.runtime || 0} (${pct(cc.runtime || 0)}%)`, 'app / environment side');
      card('review', 'Unknown', `${cc.unknown || 0} (${pct(cc.unknown || 0)}%)`, 'needs another look');
      card('pass', 'Healed by healer', st.healedCount || 0, 'failed earlier, passing now');
      card('total', 'Cached verdicts', `${st.cacheHits || 0}/${total}`, 'model calls saved');
    }
    if (graph) {
      graph.innerHTML = ''; graph.className = 'triage-bar';
      graph.setAttribute('role', 'img');
      graph.setAttribute('aria-label', `Classification mix — script ${cc.script || 0}, runtime ${cc.runtime || 0}, unknown ${cc.unknown || 0}`);
      [['script', cc.script || 0], ['runtime', cc.runtime || 0], ['unknown', cc.unknown || 0]].forEach(([k, n]) => { if (!n) return; const seg = document.createElement('div'); seg.className = 'triage-seg seg-' + k; seg.style.width = pct(n) + '%'; seg.title = `${k}: ${n}`; if (pct(n) >= 12) seg.textContent = `${k} ${pct(n)}%`; graph.appendChild(seg); });
      if (note) note.textContent = total ? `script ${cc.script || 0} · runtime ${cc.runtime || 0} · unknown ${cc.unknown || 0} — of ${total} distinct failure(s)` : 'No classified failures yet.';
    }
    if (trend) {
      trend.innerHTML = ''; trend.className = 'triage-trend';
      const rows = st.trend || []; const max = Math.max(1, ...rows.map((r) => r.failed || 0));
      rows.forEach((r) => { const wrap = document.createElement('div'); wrap.className = 'trend-col'; const bar = document.createElement('div'); bar.className = 'trend-bar'; bar.style.height = Math.max(4, Math.round(((r.failed || 0) / max) * 56)) + 'px'; bar.title = `${r.runId} · ${r.failed} failed`; const lab = document.createElement('span'); lab.textContent = r.failed || 0; wrap.append(bar, lab); trend.appendChild(wrap); });
      if (!rows.length) trend.textContent = 'No runs recorded for this project yet.';
    }
    if (healedList) {
      healedList.innerHTML = '';
      (st.healed || []).forEach((x) => { const li = document.createElement('li'); const s = document.createElement('span'); s.textContent = `${x.name} — failed in ${x.firstFailedRun}, passing since ${x.healedRun}`; li.appendChild(s); healedList.appendChild(li); });
      if (!(st.healed || []).length) { const li = document.createElement('li'); li.className = 'empty'; li.textContent = 'No healed cases recorded yet for this project — patch a script failure in the chatbot, then re-run to see it land here.'; healedList.appendChild(li); }
    }
    if (healedCount) healedCount.textContent = st.healedCount || 0;
  }

  async function loadAiTriage() {
    const status = $('#triage-status'), sum = $('#triage-summary'), box = $('#triage-cases');
    if (!sum || !box) return;
    const pSel = $('#triage-project');
    const project = (pSel && pSel.value) || 'automation-ecosystem';
    triageCurrentProject = project;
    if (status) status.textContent = 'Classifying failures… (first look per failure takes ~30–45s; cached verdicts are instant)';
    try {
      const data = await api(`/api/ai-triage?projectId=${encodeURIComponent(project)}`);
      const t = data.triage || {}, s = data.summary || {};
      if (status) status.textContent = t.ok
        ? `Project ${t.project} · model ${t.model || ''} · ${(t.failedCases || []).length} failed case(s)`
        : ('Unavailable: ' + (t.error || 'unknown error'));
      sum.textContent = s.ok
        ? `Latest run ${s.report_started} (report ${s.report_file_modified}) · total ${s.totals.total} · passed ${s.totals.passed} · failed ${s.totals.failed} · skipped ${s.totals.skipped} · flaky ${s.totals.flaky}`
        : 'No latest-run summary available yet.';
      renderTriageStats(data.stats || {}, t);
      triageAllCases = t.failedCases || [];
      triagePage = 0;
      renderTriageCases();
    } catch (e) {
      if (status) status.textContent = 'AI triage failed: ' + e.message;
    }
    const rBtn = $('#triage-refresh');
    if (pSel && !pSel.dataset.bound) { pSel.dataset.bound = '1'; pSel.addEventListener('change', () => loadAiTriage()); }
    if (rBtn && !rBtn.dataset.bound) { rBtn.dataset.bound = '1'; rBtn.addEventListener('click', () => loadAiTriage()); }
    const prevBtn = $('#triage-prev'), nextBtn = $('#triage-next');
    if (prevBtn && !prevBtn.dataset.bound) { prevBtn.dataset.bound = '1'; prevBtn.addEventListener('click', () => { triagePage -= 1; renderTriageCases(); }); }
    if (nextBtn && !nextBtn.dataset.bound) { nextBtn.dataset.bound = '1'; nextBtn.addEventListener('click', () => { triagePage += 1; renderTriageCases(); }); }
  }

  async function loadOverview() {
    try {
      const projectId = $('#hdr-project').value;
      const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
      const [ov, hist] = await Promise.all([api(`/api/overview${query}`), api(`/api/history${query}`)]);
      overview.all = hist.rows;
      overview.recentScenarios = ov.recentScenarios;
      updateRunnerDot(ov.recentScenarios);
      overview.cycles = computeCycles(hist.rows);
      const last = hist.rows[0];
      if (last && !state.lastSelection) state.lastSelection = { projectId: last.projectId, suiteId: last.suiteId, tool: last.tool, caseIds: [] };
      await refreshOverviewView();
    } catch (err) {
      $('#ov-in-view').textContent = err.message;
    }
  }

  let ovTimer;
  const queueOverview = () => { clearTimeout(ovTimer); ovTimer = setTimeout(refreshOverviewView, 180); };
  $('#ov-period').addEventListener('change', refreshOverviewView);
  $('#ov-q').addEventListener('input', queueOverview);
  $('#ov-tool').addEventListener('change', refreshOverviewView);

  async function refreshOverviewView() {
    const token = ++overview.viewToken;
    const p = overviewParams();
    const { rows } = [...p.keys()].length ? await api(`/api/history?${p}`) : { rows: overview.all };
    if (token !== overview.viewToken) return;
    overview.rows = rows;
    renderOverview();
  }

  function renderOverview() {
    const rows = overview.rows;
    const all = overview.all;
    const t = rows.reduce((a, r) => ({ total: a.total + r.total, passed: a.passed + r.passed, failed: a.failed + r.failed, skipped: a.skipped + r.skipped }),
      { total: 0, passed: 0, failed: 0, skipped: 0 });
    const stopped = rows.filter((r) => r.status === 'stopped' || r.status === 'error').length;

    // Source badge: be honest about what the numbers are built from.
    const badge = $('#ov-source');
    if (!all.length) { badge.className = 'badge-soft'; badge.textContent = 'No runs yet'; }
    else if (all.every((r) => r.projectId === 'sandbox')) { badge.className = 'badge-soft'; badge.textContent = 'Sandbox data'; }
    else { badge.className = 'badge-soft blue'; badge.textContent = 'Local history'; }

    // Outcome cards
    $('#o-total').textContent = t.total;
    $('#o-total-foot').textContent = rows.length ? `Across ${plural(rows.length, 'run')}` : 'In the selected view';
    $('#o-pass').textContent = t.passed;
    $('#o-pass-foot').textContent = t.total ? `${Math.round((t.passed / t.total) * 100)}% pass rate` : 'No cases in view';
    $('#o-fail').textContent = t.failed;
    $('#o-fail-foot').textContent = t.failed ? 'Require investigation' : 'Nothing failing';
    $('#o-review').textContent = t.skipped;
    $('#o-review-foot').textContent = stopped ? `Skipped cases · ${plural(stopped, 'stopped run')}` : 'Skipped or unclear outcome';
    $('#ov-in-view').textContent = `${plural(t.total, 'case')} in view`;

    // Hero: latest run + launch context
    const latest = rows[0];
    $('#ov-latest').innerHTML = latest
      ? `<span class="dot ${esc(latest.status)}"></span><span>Latest run ${fmtDate(latest.startedAt)}</span>`
      : '<span class="dot"></span><span>No runs in this view</span>';
    const lastAll = all[0];
    $('#launch-context').textContent = state.live && state.live.status === 'running'
      ? 'A run is in progress. Slide to open the live monitor.'
      : lastAll ? `Opens the runner with your last selection: ${lastAll.projectName} / ${lastAll.suiteName} with ${toolLabel(lastAll.tool)}.`
        : 'Opens the runner so you can choose a project, suite and tool.';

    // Runs and retests
    const recent = rows.slice(0, 16).reverse();
    const tickMax = Math.max(1, ...recent.map((r) => r.total || 0));
    $('#ov-ticks').innerHTML = recent.map((r) => {
      const pct = Math.max(18, Math.round(((r.total || 0) / tickMax) * 100));
      return `<a href="#results" class="${esc(r.status)}" style="height:${pct}%" title="${esc(`${fmtDate(r.startedAt)} · ${r.suiteName} · ${r.status}`)}" aria-label="${esc(r.status)} run"></a>`;
    }).join('');
    const CYCLE = { initial: 'Initial', retest: 'Retest', rerun: 'Rerun' };
    $('#ov-runs').innerHTML = rows.length ? rows.slice(0, 6).map((r) => {
      const cyc = overview.cycles.get(r.runId) || 'initial';
      return `<li>
        <span class="run-bar ${esc(r.status)}"></span>
        <div><span class="run-title">${esc(r.projectName)} / ${esc(r.suiteName)}</span><span class="cycle ${cyc}">${CYCLE[cyc]}</span>
          <span class="run-meta2">${esc(toolLabel(r.tool))} · ${plural(r.total, 'case')} · ${fmtDuration(r.actualSec)}</span></div>
        <div class="run-right"><div class="counts"><span class="p">${r.passed}<small>pass</small></span><span class="f">${r.failed}<small>fail</small></span><span class="s">${r.skipped}<small>review</small></span></div>
          <time datetime="${esc(r.startedAt)}">${fmtDate(r.startedAt)}</time></div>
      </li>`;
    }).join('') : '<li class="empty">No runs match this view. Widen the period or clear the search.</li>';

    renderConcerns(rows);
    renderRecentScenarios();
    renderLatestRun(latest);
    renderHandoff();
  }

  /** Pull issue details for the most recent runs that raised any. */
  async function renderConcerns(rows) {
    const token = ++overview.token;
    const withIssues = rows.filter((r) => r.issueCount > 0);
    const total = withIssues.reduce((a, r) => a + r.issueCount, 0);
    const badge = $('#ov-concern-count');
    badge.textContent = String(total);
    badge.className = `count-badge ${total ? '' : 'zero'}`;
    const list = $('#ov-concerns');
    if (!withIssues.length) { list.innerHTML = '<li class="empty">No concerns raised in this view.</li>'; return; }

    const targets = withIssues.slice(0, 5);
    await Promise.all(targets.filter((r) => !overview.details.has(r.runId)).map(async (r) => {
      try { overview.details.set(r.runId, (await api(`/api/runs/${encodeURIComponent(r.runId)}`)).issues || []); } catch { overview.details.set(r.runId, []); }
    }));
    if (token !== overview.token) return; // a newer render started

    // Group repeats (e.g. the same timeout across runs) so the panel stays short.
    const groups = new Map();
    for (const r of targets) {
      for (const i of overview.details.get(r.runId) || []) {
        const key = `${i.severity}|${i.label || i.severity}`;
        const g = groups.get(key) || { label: i.label || i.severity, severity: i.severity, count: 0, latest: null, runs: new Set() };
        g.count += 1;
        g.runs.add(r.runId);
        if (!g.latest || String(i.ts) > String(g.latest.ts)) g.latest = { ...i, run: r };
        groups.set(key, g);
      }
    }
    const sorted = [...groups.values()].sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1) || b.count - a.count);
    list.innerHTML = sorted.slice(0, 5).map((g) => `<li>
        <span class="sev-dot ${esc(g.severity)}"></span>
        <div><span class="c-label">${esc(g.label)}</span>${g.count > 1 ? `<span class="c-count">×${g.count}</span>` : ''}
          <span class="c-msg" title="${esc(g.latest.message)}">${esc(g.latest.message)}</span>
          <span class="c-where">${g.runs.size > 1 ? `${g.runs.size} runs · latest ` : ''}${esc(g.latest.run.suiteName)} · ${esc(toolLabel(g.latest.run.tool))} · ${fmtDate(g.latest.ts || g.latest.run.startedAt)}</span></div>
      </li>`).join('') + (sorted.length > 5 || withIssues.length > targets.length ? '<li class="empty"><a href="#results">See every run in the Results sheet</a></li>' : '');
    renderOverviewEvidence(rows);
  }

  function renderOverviewEvidence(rows) {
    const panel = $('#ov-evidence-panel');
    const selectedProject = $('#hdr-project').value;
    if (!selectedProject) { panel.hidden = true; return; }
    panel.hidden = false;
    const failedRuns = rows.filter((r) => r.failed > 0 || r.issueCount > 0);
    const totalFailedCases = rows.reduce((a, r) => a + (r.failed || 0), 0);
    const badge = $('#ov-evidence-count');
    badge.textContent = String(totalFailedCases || failedRuns.length);
    badge.className = `count-badge ${totalFailedCases || failedRuns.length ? '' : 'zero'}`;
    const list = $('#ov-evidence-list');
    if (!failedRuns.length) {
      list.innerHTML = '<li class="empty">No failure evidence recorded for this project in the current view.</li>';
      return;
    }
    list.innerHTML = failedRuns.slice(0, 5).map((r) => {
      const details = overview.details.get(r.runId) || [];
      const firstErr = details.find((d) => d.severity === 'error') || details[0];
      return `<li>
        <span class="sev-dot ${r.failed > 0 ? 'error' : ''}"></span>
        <div><span class="c-label">${esc(r.suiteName)}</span><span class="c-count">${plural(r.failed, 'failure')}</span>
          <span class="c-msg">${firstErr ? esc(firstErr.message) : `${plural(r.issueCount, 'issue')} recorded`}</span>
          <span class="c-where">${esc(toolLabel(r.tool))} · ${fmtDate(r.startedAt)} · <a href="#results">Inspect in Results</a></span></div>
      </li>`;
    }).join('');
  }

  function renderRecentScenarios() {
    const project = $('#hdr-project').value;
    const q = $('#ov-q').value.trim().toLowerCase();
    const list = overview.recentScenarios.filter((c) =>
      (!project || c.projectId === project) && (!q || `${c.name} ${c.suiteName}`.toLowerCase().includes(q)));
    $('#ov-recent-meta').textContent = list.length ? plural(list.length, 'scenario') : '';
    $('#ov-recent').innerHTML = list.length ? list.map((c) => {
      const fresh = (Date.now() - Date.parse(c.addedAt)) / 86400000 <= 3;
      const idx = overview.recentScenarios.indexOf(c);
      return `<li>
        <div><span class="sc-name">${esc(c.name)}</span>${c.negative ? '<span class="tag neg">negative</span>' : ''}
          <span class="sc-meta">${esc(c.projectName)} / ${esc(c.suiteName)}</span></div>
        <div class="sc-right">
          <span class="sc-date">${fresh ? '<span class="sc-new">New · </span>' : ''}${esc(c.addedAt)}</span>
          <button class="load-btn" data-load="${idx}" title="Load this scenario into the runner">Load</button>
        </div></li>`;
    }).join('') : '<li class="empty">No recently added scenarios in this view. Add an "addedAt" date to cases in ecosystem.config.json.</li>';
  }

  function renderLatestRun(r) {
    if (!r) {
      $('#ov-last-meta').textContent = '';
      $('#ov-last-run').innerHTML = '<p class="empty">No runs in this view yet. Slide to start automation to record one.</p>';
      return;
    }
    $('#ov-last-meta').textContent = fmtDate(r.finishedAt || r.startedAt);
    const delta = Number.isFinite(r.actualSec) && Number.isFinite(r.estimatedSec) ? r.actualSec - r.estimatedSec : null;
    $('#ov-last-run').innerHTML = `
      <div class="lr-top"><div><div class="lr-title">${esc(r.projectName)} / ${esc(r.suiteName)}</div>
        <div class="lr-sub">${esc(toolLabel(r.tool))} · <span class="mono">${esc(r.runId)}</span></div></div>${statusPill(r.status)}</div>
      <div class="lr-stats">
        <div class="p"><b>${r.passed}</b><span>Passed</span></div>
        <div class="f"><b>${r.failed}</b><span>Failed</span></div>
        <div class="s"><b>${r.skipped}</b><span>Needs review</span></div>
        <div><b>${fmtDuration(r.actualSec)}</b><span>${delta === null ? 'Duration' : `${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${fmtDuration(Math.abs(delta))} vs est.`}</span></div>
      </div>
      ${ratioBar(r.passed, r.failed, r.skipped)}
      <div class="lr-foot"><span>${r.issueCount ? `${plural(r.issueCount, 'issue')} detected` : 'No issues detected'}</span>
        ${r.reportUrl ? `<a href="${esc(r.reportUrl)}">Excel report</a>` : ''}</div>`;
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
      ${!(h.openItems && h.openItems.length) && h.nextStep ? `<p>Next step: ${esc(h.nextStep)}</p>` : ''}`;
  }

  $('#ov-recent').addEventListener('click', (e) => {
    const i = e.target.dataset.load;
    if (i === undefined) return;
    const c = overview.recentScenarios[Number(i)];
    if (!c) return;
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
    const setPos = (x) => { knob.style.transform = `translateX(${x}px)`; fill.style.width = `${x + knob.offsetWidth + 10}px`; };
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
  const caseBoxes = () => [...document.querySelectorAll('#sel-cases input[type="checkbox"]')];
  const visibleBoxes = () => caseBoxes().filter((b) => !b.closest('.case-row').hidden);
  const checkedCases = () => caseBoxes().filter((b) => b.checked).map((b) => b.value);
  const TOOL_HINT = { playwright: 'Web browsers', appium: 'Android device', both: 'Web + Android', k6: 'Load & performance' };
  const ICON = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</g></svg>`;
  const ENGINE_ICON = {
    playwright: ICON('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M3 9h18M6.5 6.8h.01M9 6.8h.01"/>'),
    appium: ICON('<rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M11 18.2h2"/>'),
    both: ICON('<rect x="2" y="5" width="13" height="11" rx="1.6"/><path d="M6 19.5h5"/><rect x="16.5" y="8" width="5.5" height="11.5" rx="1.3"/>'),
    k6: ICON('<path d="M3 12h4l2.5-6 4 12 2.5-6H21"/>'),
  };
  const runnerCtx = { key: null, rows: [], details: new Map(), token: 0 };

  function fillProjects(preferred) {
    const ps = state.config.projects;
    const requested = preferred === undefined ? $('#hdr-project').value : preferred;
    const valid = requested && ps.some((p) => p.id === requested) ? requested : '';
    $('#sel-project').innerHTML = `<option value="">Choose a project</option>${ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}`;
    sel.projectId = valid || null;
    $('#sel-project').value = sel.projectId || '';
  }
  function fillSuites(preferred) {
    const ss = project() ? project().suites : [];
    $('#sel-suite').innerHTML = `${ss.length ? '' : '<option value="">Choose a project first</option>'}${ss.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}`;
    sel.suiteId = preferred && ss.some((s) => s.id === preferred) ? preferred : (ss[0] ? ss[0].id : null);
    $('#sel-suite').value = sel.suiteId || '';
  }

  function renderSuiteDesc() {
    const s = suite();
    if (!s) { $('#suite-desc').textContent = ''; return; }
    const neg = s.cases.filter((c) => c.negative).length;
    const tags = [...new Set(s.cases.flatMap((c) => c.tags || []))].filter((t) => t !== 'negative');
    $('#suite-desc').innerHTML = `${plural(s.cases.length, 'case')}${neg ? ` · ${neg} negative` : ''}${s.rotatesCredential ? ' · rotates the test password' : ''}
      ${tags.length ? `<br>${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}` : ''}`;
  }

  function renderEngines() {
    const s = suite();
    const allowed = s ? s.allowedTools : [];
    $('#sel-tools').innerHTML = Object.entries(state.config.tools).map(([id, t]) => {
      const ok = allowed.includes(id);
      const last = runnerCtx.rows.find((r) => r.tool === id);
      const lastTxt = !ok ? 'Not set up for this suite'
        : last ? `<span class="d ${esc(last.status)}"></span>${esc(last.status)} · ${esc(daysAgo(last.startedAt))}` : 'No runs yet';
      return `<label class="engine ${ok ? '' : 'disabled'}" title="${ok ? esc(t.label) : 'Not available for this suite'}">
        <input type="radio" name="tool" value="${esc(id)}" ${ok ? '' : 'disabled'} ${sel.tool === id ? 'checked' : ''}>
        <span class="e-icon">${ENGINE_ICON[id] || ENGINE_ICON.playwright}</span>
        <span class="e-name">${esc(t.label)}</span><span class="e-hint">${esc(TOOL_HINT[id] || '')}</span>
        <span class="e-last">${lastTxt}</span></label>`;
    }).join('');
    $('#tool-note').textContent = `${allowed.length} of ${Object.keys(state.config.tools).length} available for this suite`;
  }

  function renderCases(caseIds) {
    const s = suite();
    const only = caseIds && caseIds.length ? new Set(caseIds) : null;
    $('#case-search').value = '';
    $('#sel-cases').innerHTML = s && s.cases.length ? s.cases.map((c) => {
      const hay = `${c.name} ${(c.tags || []).join(' ')} ${c.negative ? 'negative' : ''}`.toLowerCase();
      const tags = (c.negative ? '<span class="tag neg">negative</span>' : '') +
        (c.tags || []).filter((t) => t !== 'negative').map((t) => `<span class="tag">${esc(t)}</span>`).join('');
      return `<label class="case-row ${only && only.has(c.id) ? 'flash' : ''}" data-search="${esc(hay)}">
        <input type="checkbox" value="${esc(c.id)}" ${!only || only.has(c.id) ? 'checked' : ''}>
        <span><span class="c-name">${esc(c.name)}</span>${tags ? `<span class="c-tags">${tags}</span>` : ''}</span>
        <span class="last-res" data-case="${esc(c.id)}"></span></label>`;
    }).join('') : '<p class="empty" style="padding:.8rem">This suite lists no cases; the whole suite will run.</p>';
    if (only) setTimeout(() => document.querySelectorAll('#sel-cases .flash').forEach((l) => l.classList.remove('flash')), 1600);
  }

  function fillToolsAndCases(preferredTool, caseIds) {
    const s = suite();
    const allowed = s ? s.allowedTools : [];
    if (preferredTool && allowed.includes(preferredTool)) sel.tool = preferredTool;
    if (!allowed.includes(sel.tool)) sel.tool = allowed[0] || null;
    renderSuiteDesc();
    renderEngines();
    renderCases(caseIds);
    updateCaseCount();
    refreshPreview();
    loadCredentialStatus();
    loadRunnerContext();
  }

  function syncRunnerProject(projectId) {
    if (!state.config) return;
    if ($('#sel-project').value !== (projectId || '')) fillProjects(projectId || '');
    fillSuites();
    runnerCtx.key = null;
    runnerCtx.rows = [];
    fillToolsAndCases();
  }

  function updateCaseCount() {
    const s = suite();
    const total = s ? s.cases.length : 0;
    const n = checkedCases().length;
    const hidden = caseBoxes().length - visibleBoxes().length;
    $('#case-count').textContent = total ? `${n} of ${total} selected${hidden ? ` · ${hidden} hidden by filter` : ''}` : '';
    $('#btn-toggle-cases').textContent = visibleBoxes().some((b) => b.checked) ? 'Clear all' : 'Select all';
  }

  /** History for the chosen project + suite: drives engine "last run", per-case results and recent runs. */
  async function loadRunnerContext() {
    if (!sel.projectId || !sel.suiteId) return;
    const key = `${sel.projectId}|${sel.suiteId}`;
    const token = ++runnerCtx.token;
    if (runnerCtx.key !== key) {
      try {
        const { rows } = await api(`/api/history?${new URLSearchParams({ projectId: sel.projectId, suiteId: sel.suiteId })}`);
        if (token !== runnerCtx.token) return;
        runnerCtx.rows = rows;
        runnerCtx.key = key;
      } catch { runnerCtx.rows = []; }
      renderEngines();
    }
    renderSelRecent();
    updateCaseResults(token);
  }

  async function updateCaseResults(token = runnerCtx.token) {
    const last = runnerCtx.rows.find((r) => r.tool === sel.tool);
    document.querySelectorAll('#sel-cases .last-res').forEach((el) => { el.innerHTML = ''; });
    if (!last) { $('#case-legend').textContent = sel.tool ? `No previous results with ${toolLabel(sel.tool)}.` : ''; return; }
    if (!runnerCtx.details.has(last.runId)) {
      try { runnerCtx.details.set(last.runId, await api(`/api/runs/${encodeURIComponent(last.runId)}`)); } catch { return; }
    }
    if (token !== runnerCtx.token) return;
    const run = runnerCtx.details.get(last.runId);
    const BADGE = { passed: 'PASS', failed: 'FAIL', skipped: 'SKIP' };
    const rank = { failed: 0, skipped: 1, passed: 2 };
    let found = 0;
    document.querySelectorAll('#sel-cases .last-res').forEach((el) => {
      const recs = (run.cases || []).filter((c) => c.caseId === el.dataset.case);
      if (!recs.length) return;
      found += 1;
      const worst = recs.slice().sort((a, b) => (rank[a.status] ?? 3) - (rank[b.status] ?? 3))[0];
      const dur = recs.reduce((a, c) => a + (Number.isFinite(c.durationMs) ? c.durationMs : 0), 0);
      el.innerHTML = `<span class="badge ${BADGE[worst.status] || 'LOG'}">${BADGE[worst.status] || '·'}</span><span>${dur ? `${(dur / 1000).toFixed(1)}s` : ''}</span>`;
    });
    $('#case-legend').textContent = found
      ? `Last result per case from ${fmtDate(last.startedAt)} (${toolLabel(last.tool)}).`
      : `The last ${toolLabel(sel.tool)} run recorded no per-case results.`;
  }

  function renderSelRecent() {
    const rows = runnerCtx.rows.filter((r) => r.tool === sel.tool).slice(0, 3);
    $('#sel-recent').innerHTML = rows.length ? rows.map((r) => `<li>
        <span class="d ${esc(r.status)}"></span>
        <span>${fmtDate(r.startedAt)}<span class="m"> · ${r.passed} pass · ${r.failed} fail · ${r.skipped} review</span></span>
        <span class="r">${fmtDuration(r.estimatedSec)} → ${fmtDuration(r.actualSec)}${deltaCell(r.estimatedSec, r.actualSec)}</span>
      </li>`).join('') : '<li class="empty">No runs of this selection yet.</li>';
  }

  /** Pre-select project/suite/tool/cases (used by Start automation, Load and the header project). */
  function loadSelection(s) {
    if (!state.config || !s) return;
    if (s.projectId) {
      $('#hdr-project').value = s.projectId;
      if (!$('#screen-overview').hidden) refreshOverviewView();
    }
    fillProjects(s.projectId);
    const migratedSuites = new Set([
      'mod-shift', 'mod-orders', 'mod-payments', 'mod-wallet', 'mod-returns', 'mod-petty-cash', 'mod-all',
      'scenario-s01', 'scenario-s02', 'scenario-s03', 'scenario-s04', 'scenario-s05', 'scenario-s06', 'scenario-s07', 'scenarios',
    ]);
    const requestedSuite = migratedSuites.has(s.suiteId) ? 'business-workflows' : s.suiteId;
    fillSuites(requestedSuite);
    const availableCaseIds = new Set((suite() && suite().cases || []).map((c) => c.id));
    const caseIds = Array.isArray(s.caseIds) ? s.caseIds.filter((id) => availableCaseIds.has(id)) : [];
    // A removed suite/case can remain in run history. If none of its case IDs
    // exist in the current catalog, show the whole mapped suite as selectable.
    fillToolsAndCases(s.tool, caseIds);
  }

  $('#sel-project').addEventListener('change', (e) => {
    sel.projectId = e.target.value || null;
    $('#hdr-project').value = sel.projectId || '';
    runnerCtx.key = null;
    runnerCtx.rows = [];
    fillSuites();
    fillToolsAndCases();
  });
  $('#sel-suite').addEventListener('change', (e) => { sel.suiteId = e.target.value; fillToolsAndCases(); });
  $('#sel-tools').addEventListener('change', (e) => {
    if (e.target.name !== 'tool') return;
    sel.tool = e.target.value;
    renderSelRecent();
    updateCaseResults();
    refreshPreview();
  });
  $('#sel-cases').addEventListener('change', () => { updateCaseCount(); refreshPreview(); });
  $('#case-search').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    document.querySelectorAll('#sel-cases .case-row').forEach((row) => { row.hidden = q && !row.dataset.search.includes(q); });
    updateCaseCount();
  });
  $('#btn-toggle-cases').addEventListener('click', () => {
    const boxes = visibleBoxes();
    const anyChecked = boxes.some((b) => b.checked);
    boxes.forEach((b) => { b.checked = !anyChecked; });
    updateCaseCount();
    refreshPreview();
  });
  $('#hdr-project').addEventListener('change', (e) => {
    if (!$('#screen-overview').hidden) refreshOverviewView();
    if (!$('#screen-configure').hidden) syncRunnerProject(e.target.value);
    if (!$('#screen-monitor').hidden) renderMonitor(state.live);
  });
  document.querySelectorAll('input[name="pie-mode"]').forEach((r) => r.addEventListener('change', refreshPreview));

  function selectionQuery() {
    const s = suite();
    const ids = checkedCases();
    const all = s && ids.length === s.cases.length;
    return new URLSearchParams({ projectId: sel.projectId || '', suiteId: sel.suiteId || '', tool: sel.tool || '', caseIds: all ? '' : ids.join(',') });
  }

  function renderSummary() {
    const s = suite();
    const p = project();
    const total = s ? s.cases.length : 0;
    $('#run-summary').innerHTML = s ? `
      <dt>Project</dt><dd title="${esc(p.name)}">${esc(p.name)}</dd>
      <dt>Suite</dt><dd title="${esc(s.name)}">${esc(s.name)}</dd>
      <dt>Engine</dt><dd>${esc(toolLabel(sel.tool))}</dd>
      <dt>Cases</dt><dd>${total ? `${checkedCases().length} of ${total}` : 'Whole suite'}</dd>` : '';
  }

  let previewTimer;
  function refreshPreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      if (!state.config) return;
      if (!sel.projectId || !sel.suiteId || !sel.tool) {
        $('#btn-run').disabled = true;
        $('#run-error').textContent = 'Choose a project, suite and tool before starting a run.';
        $('#run-summary').innerHTML = '';
        $('#eta-value').textContent = '–';
        $('#eta-note').textContent = 'Choose a project, suite and tool to see an estimate.';
        return;
      }
      const s = suite();
      const noneChecked = s && s.cases.length && checkedCases().length === 0;
      const busy = state.live && state.live.status === 'running';
      $('#btn-run').disabled = noneChecked || busy;
      $('#run-error').textContent = noneChecked ? 'Select at least one test case.' : busy ? 'A run is in progress. Open Live Monitor to follow it.' : '';
      renderSummary();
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
    const parts = [['passed', 'Passed'], ['failed', 'Failed'], ['skipped', 'Needs review']];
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
    svg.innerHTML = `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${c.track}" stroke-width="20"/>` + parts.map(([k, label]) => {
      const len = (b[k] / b.total) * C;
      const seg = b[k] ? `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${c[k]}" stroke-width="20"
        stroke-dasharray="${Math.max(len - GAP, 0.01)} ${C - len + GAP}" stroke-dashoffset="${-offset}" transform="rotate(-90 60 60)"><title>${label}: ${b[k]}</title></circle>` : '';
      offset += len;
      return seg;
    }).join('') +
      `<text x="60" y="62" text-anchor="middle" font-size="22" font-weight="800" fill="${css('--ink')}">${Math.round((b.passed / b.total) * 100)}%</text>
       <text x="60" y="77" text-anchor="middle" font-size="9" fill="${css('--muted')}">passed</text>`;
    $('#pie-legend').innerHTML = parts.map(([k, label]) =>
      `<li><span class="sw" style="background:${c[k]}"></span>${label}<span class="n">${b[k]}</span><span class="pct">${Math.round((b[k] / b.total) * 100)}%</span></li>`).join('');
    $('#pie-note').textContent = b.mode === 'all'
      ? `Every case execution across ${plural(b.runsConsidered, 'run')}.`
      : `Latest result per case and engine, across ${plural(b.runsConsidered, 'run')}.`;
  }

  async function loadCredentialStatus() {
    if (!sel.projectId) return;
    const el = $('#cred-status');
    try {
      const c = await api(`/api/credentials/status?projectId=${encodeURIComponent(sel.projectId)}&suiteId=${encodeURIComponent(sel.suiteId || '')}`);
      const rotate = suite() && suite().rotatesCredential ? ' This suite rotates the password; the workbook updates only after the test confirms it.' : '';
      el.className = c.available ? 'cred' : 'cred warn';
      el.textContent = c.available
        ? `Signs in as ${c.username} (${c.source} credential${c.lastChangedAt ? `, changed ${fmtDate(c.lastChangedAt)}` : ''}).${rotate}`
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
      runnerCtx.key = null; // history changes after this run
      resetMonitor(snap);
      location.hash = 'monitor';
    } catch (err) {
      $('#run-error').textContent = err.message;
      $('#btn-run').disabled = false;
    }
  });

  function syncEnvUi(envName) {
    const val = envName === 'prod' ? 'prod' : 'dev';
    $('#sel-environment').value = val;
    document.querySelectorAll('#hdr-env .env-btn').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.env === val));
    });
  }

  async function switchEnvironment(targetEnv) {
    const select = $('#sel-environment');
    const before = state.config.environment.name;
    if (targetEnv === before) return;
    select.disabled = true;
    document.querySelectorAll('#hdr-env .env-btn').forEach((b) => { b.disabled = true; });
    $('#run-error').textContent = '';
    try {
      await api('/api/environment', { method: 'POST', body: JSON.stringify({ environment: targetEnv }) });
      location.reload();
    } catch (err) {
      syncEnvUi(before);
      $('#run-error').textContent = err.message;
      const b = $('#config-warnings');
      b.hidden = false;
      b.innerHTML = `<strong>Environment switch:</strong> ${esc(err.message)}`;
      select.disabled = false;
      document.querySelectorAll('#hdr-env .env-btn').forEach((btn) => { btn.disabled = false; });
    }
  }

  $('#sel-environment').addEventListener('change', (e) => switchEnvironment(e.currentTarget.value));
  $('#hdr-env').addEventListener('click', (e) => {
    const btn = e.target.closest('.env-btn');
    if (btn && !btn.disabled) switchEnvironment(btn.dataset.env);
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
    // Playwright progress lines ("[3/19] [chromium] › ... › <test title>") only announce which test starts.
    // Test titles often contain words like "error", "rejected" or "wrong password", so they must not be FAIL.
    if (/^\[\d+\/\d+\]\s/.test(m.trim())) return 'RUN';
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
    if (snap && snap.selection) state.lastSelection = snap.selection;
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

  const STATE_LABEL = { running: 'Running', passed: 'Passed', failed: 'Failed', stopped: 'Stopped', error: 'Error', skipped: 'Skipped' };

  function renderMonitor(s) {
    const running = s && s.status === 'running';
    const idle = !s || s.status === 'idle' || !s.runId;
    const selectedProject = $('#hdr-project').value;
    // Older/long-lived runner processes may still return snapshots without projectId.
    // The selection already carries the canonical ID, so use it as a compatibility fallback.
    const runProjectId = s && (s.projectId || (s.selection && s.selection.projectId));
    const outOfScope = !idle && selectedProject && runProjectId !== selectedProject;
    // This badge describes the global runner lock, so refresh it even when the
    // selected project hides the run details below.
    renderLockPill();
    $('#mon-scope-banner').hidden = !outOfScope;
    $('#mon-content').hidden = outOfScope;
    if (outOfScope) {
      $('#mon-scope-banner').textContent = running
        ? 'The active run is hidden because it belongs to a different project than the one selected above.'
        : 'The latest run is hidden because it belongs to a different project than the one selected above.';
      $('#btn-stop').hidden = true;
      $('#btn-stop').disabled = true;
      $('#mon-to-runner').hidden = false;
      $('#mon-state').className = 'run-state';
      $('#mon-state').textContent = 'Filtered';
      $('#mon-title').textContent = running ? 'No live run for this project.' : 'No recent run for this project.';
      $('#mon-sub').textContent = `The ${running ? 'active' : 'latest'} run belongs to a different project. Choose that project above to view it.`;
      return;
    }
    document.querySelectorAll('.live-dot').forEach((el) => { el.hidden = !running; });
    $('#btn-stop').hidden = !running;
    $('#btn-stop').disabled = !running;
    $('#mon-to-runner').hidden = running;
    $('#mon-to-runner').textContent = idle ? 'Open the Runner' : 'Run again';
    $('#screen-monitor').classList.toggle('monitor-idle', idle);
    const st = $('#mon-state');
    if (idle) {
      st.className = 'run-state';
      st.textContent = 'Idle';
      $('#mon-title').textContent = 'No run in progress.';
      $('#mon-sub').textContent = 'Start one from the Runner. Progress, console output and issues appear here as they happen.';
      $('#mon-eta-note').textContent = '';
      $('#mon-evidence-grid').innerHTML = '<p class="empty">No active run to inspect.</p>';
      const idleBadge = $('#mon-evidence-badge');
      if (idleBadge) { idleBadge.className = 'badge-soft'; idleBadge.textContent = 'Waiting'; }
      return;
    }
    st.className = `run-state ${esc(s.status)}`;
    st.textContent = STATE_LABEL[s.status] || s.status;
    $('#mon-title').textContent = `${s.projectName} / ${s.suiteName}`;
    const envLabel = s.environment && s.environment.name === 'prod' ? 'Live' : 'Test';
    $('#mon-sub').innerHTML = `${esc(envLabel)} · ${esc(s.toolLabel)} · ${plural(s.caseCount, 'case')} · started ${fmtDate(s.startedAt)} <span class="mono">${esc(s.runId)}</span>`;
    $('#mon-started').textContent = `Since ${new Date(s.startedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    $('#mon-eta-note').textContent = Number.isFinite(s.etaSec) ? `Estimated ${fmtDuration(s.etaSec)}` : '';
    $('#mon-fill').classList.toggle('running', running);
    updateClock(s);
    renderMonitorEvidence();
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
    $('#mon-eta-foot').textContent = done ? `Estimated ${fmtDuration(eta)}, took ${fmtDuration(elapsed)}`
      : over ? 'Running longer than estimated' : 'Based on the estimate and progress';

    const steps = t.steps || live.steps || [];
    const idx = t.stepIndex ?? live.stepIndex;
    $('#mon-steps').innerHTML = steps.length > 1 ? steps.map((st, i) => {
      const finished = st.exitCode !== null && st.exitCode !== undefined;
      const cls = status === 'running' && i === idx ? 'active' : finished ? 'done' : '';
      return `<span style="width:${(st.weight * 100).toFixed(1)}%" class="${cls}">${esc(toolLabel(st.tool))}${finished ? (st.exitCode === 0 ? ' ✓' : ' ✗') : ''}</span>`;
    }).join('') : '';
    const cur = steps[idx];
    $('#mon-step-foot').textContent = status === 'running' && steps.length > 1 && cur
      ? `Step ${idx + 1} of ${steps.length}: ${toolLabel(cur.tool)}` : 'Of the selected run';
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
    $('#mon-issue-total').textContent = String(err + warn);
    $('#mon-issue-total').classList.toggle('has-errors', err > 0);
    $('#mon-issue-foot').textContent = err + warn ? `${err} error${err === 1 ? '' : 's'} · ${warn} warning${warn === 1 ? '' : 's'}` : 'Errors and warnings so far';
    renderMonitorEvidence();
  }

  function renderMonitorEvidence() {
    const grid = $('#mon-evidence-grid');
    const badge = $('#mon-evidence-badge');
    const evidence = (state.live && Array.isArray(state.live.evidence)) ? state.live.evidence : [];
    const withImgs = evidence.filter((it) => it.images && it.images.length).length;
    const status = state.live && state.live.status;
    const finished = status && status !== 'running' && status !== 'idle';
    if (badge) {
      badge.className = withImgs ? 'badge-soft blue' : 'badge-soft';
      badge.textContent = evidence.length
        ? (withImgs ? `${withImgs} screenshot${withImgs === 1 ? '' : 's'}` : 'No screenshots')
        : (finished ? 'Clean' : 'Waiting');
    }
    if (evidence.length) {
      grid.innerHTML = evidence.slice(0, 8).map((it) => `<article class="evidence-card">
        <div class="evidence-card-head"><span class="evidence-card-title">${esc(it.name || it.caseId)}</span><span class="badge FAIL">FAIL</span></div>
        <span class="evidence-card-msg" title="${esc(it.message)}">${esc(it.message)}</span>
        ${it.images && it.images.length
          ? `<a class="evidence-thumb-link" href="${esc(it.images[0])}" target="_blank" rel="noopener"><img src="${esc(it.images[0])}" alt="Failure screenshot for ${esc(it.name || it.caseId)}" loading="lazy"></a>`
          : '<div class="evidence-placeholder"><span>No screenshot (API / non-UI)</span><span class="badge-soft">Text only</span></div>'}
      </article>`).join('');
      return;
    }
    grid.innerHTML = '<p class="empty">No failed cases recorded for this run yet. UI failures show a screenshot here once the test finishes.</p>';
  }

  function renderFinished(s) {
    const sum = s.summary || {};
    const box = $('#mon-finished');
    box.hidden = false;
    box.className = `panel result-banner ${esc(s.status)}`;
    $('#mon-fill').className = `fill ${s.status}`;
    const icon = { passed: '✓', failed: '✗', error: '!', stopped: '■' }[s.status] || '·';
    // "Run failed" is reserved for runs that did not complete. A run that finished every test but had
    // some failing tests is "completed with failures" (status stays "failed" for history and filters).
    const counted = (sum.passed || 0) + (sum.failed || 0) + (sum.skipped || 0);
    const completed = s.status === 'failed' && (sum.total ? counted >= sum.total : counted > 0);
    const title = completed
      ? `Run completed with ${sum.failed || 0} failed test${sum.failed === 1 ? '' : 's'}`
      : `Run ${esc(STATE_LABEL[s.status] || s.status).toLowerCase()}`;
    box.innerHTML = `<span class="rb-icon" aria-hidden="true">${icon}</span>
      <div><h2>${title}</h2>
        <p>${sum.passed ?? 0} passed · ${sum.failed ?? 0} failed · ${sum.skipped ?? 0} need review · ${fmtDuration(s.elapsedSec)} (estimated ${fmtDuration(s.etaSec)})</p>
        ${s.credential && s.credential.rotation ? `<p>Password rotation: ${esc(s.credential.rotation.note)}</p>` : ''}</div>
      <div class="actions">${s.reportUrl ? `<a class="button" href="${esc(s.reportUrl)}">Excel report</a>` : ''}<a class="button" href="#results">Results sheet</a></div>`;
  }

  $('#mon-to-runner').addEventListener('click', (e) => {
    if (!state.lastSelection) return; // plain link to the Runner
    e.preventDefault();
    loadSelection(state.lastSelection);
    location.hash = 'configure';
  });

  $('#btn-stop').addEventListener('click', async () => {
    $('#btn-stop').disabled = true;
    await api('/api/runs/current/stop', { method: 'POST' }).catch(() => {});
  });

  // ---------------------------------------------------------- live stream (unchanged event contract)
  function connect() {
    const es = new EventSource('/api/stream');
    const conn = (cls, text) => { $('#conn-state').className = `pill quiet ${cls}`; $('#conn-state').querySelector('.pill-v').textContent = text; };
    es.addEventListener('open', () => conn('ok', 'Connected'));
    es.addEventListener('error', () => conn('warn', 'Reconnecting'));
    es.addEventListener('hello', (e) => {
      const s = JSON.parse(e.data);
      updateTabTitle(s.status);
      if (s.status !== 'idle') {
        api('/api/runs/current').then((full) => { resetMonitor(full); if (full.status !== 'running') renderFinished(full); });
      } else renderMonitor(s);
    });
    es.addEventListener('status', (e) => {
      const s = JSON.parse(e.data);
      updateTabTitle(s.status);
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
      if (state.live && t.runId === state.live.runId) {
        state.live = { ...state.live, ...t };
        updateClock(t);
        if (t.evidence) renderMonitorEvidence();
      }
    });
    es.addEventListener('finished', (e) => {
      const s = JSON.parse(e.data);
      state.live = { ...state.live, ...s, logs: [] };
      updateTabTitle(s.status || 'passed', true);
      renderIssues();
      renderMonitor(state.live);
      updateClock(s);
      renderFinished(s);
      refreshPreview();
      if (!$('#screen-overview').hidden) loadOverview();
    });
  }

  // ---------------------------------------------------------- results sheet
  const results = { rows: [], all: [], cycles: new Map(), sort: { key: 'startedAt', dir: 'desc' }, limit: 10, open: new Set(), details: new Map(), request: 0 };
  const PAGE = 10;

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
    const token = ++results.request;
    const p = filterParams();
    $('#btn-export-csv').href = `/api/export?format=csv&${p}`;
    $('#btn-export-xlsx').href = `/api/export?format=xlsx&${p}`;
    try {
      const projectQuery = $('#hdr-project').value ? `?projectId=${encodeURIComponent($('#hdr-project').value)}` : '';
      const [filtered, all] = await Promise.all([api(`/api/history?${p}`), api(`/api/history${projectQuery}`)]);
      if (token !== results.request) return;
      results.rows = filtered.rows;
      results.all = all.rows;
      results.cycles = computeCycles(all.rows);
      results.limit = PAGE;
      renderResultsSummary(p);
      renderResultsTable();
    } catch (err) {
      if (token !== results.request) return;
      $('#res-rows').innerHTML = `<tr><td colspan="8" class="error-text">${esc(err.message)}</td></tr>`;
    }
  }

  function renderResultsSummary(p) {
    const rows = results.rows;
    const filtered = [...p.keys()].length > 0;
    $('#res-count').textContent = `${plural(results.all.length, 'run')} recorded`;
    const t = rows.reduce((a, r) => ({ total: a.total + r.total, passed: a.passed + r.passed, failed: a.failed + r.failed, skipped: a.skipped + r.skipped, issues: a.issues + (r.issueCount || 0) }),
      { total: 0, passed: 0, failed: 0, skipped: 0, issues: 0 });
    const failedRuns = rows.filter((r) => r.status === 'failed' || r.status === 'error').length;
    $('#r-runs').textContent = rows.length;
    $('#r-runs-foot').textContent = rows.length ? `${rows.length - failedRuns} passed · ${failedRuns} failed${filtered ? ' · filtered' : ''}` : 'No runs match';
    $('#r-rate').textContent = t.total ? `${Math.round((t.passed / t.total) * 100)}%` : '–';
    $('#r-rate-foot').textContent = t.total ? `${t.passed} of ${plural(t.total, 'case')} passed` : 'No cases in view';
    const gaps = rows.filter((r) => Number.isFinite(r.estimatedSec) && r.estimatedSec > 0 && Number.isFinite(r.actualSec))
      .map((r) => Math.abs(r.actualSec - r.estimatedSec) / r.estimatedSec).sort((a, b) => a - b);
    const med = gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
    $('#r-acc').textContent = med === null ? '–' : `±${Math.round(med * 100)}%`;
    $('#r-acc-foot').textContent = med === null ? 'Needs runs with an estimate' : `Median gap between estimate and actual (${plural(gaps.length, 'run')})`;
    $('#r-issues').textContent = t.issues;
    $('#r-issues-foot').textContent = t.issues ? `Across ${plural(rows.filter((r) => r.issueCount).length, 'run')}` : 'Nothing flagged';
    if (rows.length) {
      const first = rows[rows.length - 1].startedAt;
      const last = rows[0].startedAt;
      $('#res-range').textContent = `${new Date(first).toLocaleDateString([], { month: 'short', day: 'numeric' })} – ${new Date(last).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
    } else $('#res-range').textContent = '';
  }

  function sortedRows() {
    const { key, dir } = results.sort;
    const val = (r) => (key === 'startedAt' ? Date.parse(r.startedAt) : Number(r[key]) || 0);
    return results.rows.slice().sort((a, b) => (dir === 'asc' ? val(a) - val(b) : val(b) - val(a)));
  }

  function renderResultsTable() {
    document.querySelectorAll('.sort').forEach((b) => {
      if (b.dataset.sort === results.sort.key) b.dataset.dir = results.sort.dir; else delete b.dataset.dir;
    });
    const rows = sortedRows();
    const shown = rows.slice(0, results.limit);
    const CYCLE = { initial: 'Initial', retest: 'Retest', rerun: 'Rerun' };
    $('#res-rows').innerHTML = shown.length ? shown.map((r) => {
      const open = results.open.has(r.runId);
      const cyc = results.cycles.get(r.runId) || 'initial';
      const main = `<tr class="run-row ${open ? 'open' : ''}" data-run="${esc(r.runId)}" tabindex="0" aria-expanded="${open}">
        <td class="c-started"><span class="chev" aria-hidden="true">›</span> ${fmtDate(r.startedAt)}<span class="small mono">${esc(r.runId)}</span></td>
        <td class="c-suite">${esc(r.projectName)} / ${esc(r.suiteName)}<span class="cycle ${cyc}">${CYCLE[cyc]}</span></td>
        <td class="c-tool" data-label="Engine">${esc(toolLabel(r.tool))}</td>
        <td class="c-status">${statusPill(r.status)}</td>
        <td class="c-results"><div class="res-cell">${ratioBar(r.passed, r.failed, r.skipped)}
          <div class="res-nums"><span class="p">${r.passed} pass</span><span class="f">${r.failed} fail</span><span class="s">${r.skipped} review</span></div></div></td>
        <td class="num c-time" data-label="Est. → actual">${fmtDuration(r.estimatedSec)} → ${fmtDuration(r.actualSec)}${deltaCell(r.estimatedSec, r.actualSec)}</td>
        <td class="num c-issues"><span class="issue-count ${r.issueCount ? '' : 'zero'}" title="${plural(r.issueCount, 'issue')}">${r.issueCount ? `${r.issueCount} ${r.issueCount === 1 ? 'issue' : 'issues'}` : 'No issues'}</span></td>
        <td class="c-report">${r.reportUrl ? `<a href="${esc(r.reportUrl)}" data-stop>Excel report</a>` : `<button class="link" data-report="${esc(r.runId)}" data-stop type="button">Create report</button>`}</td>
      </tr>`;
      return open ? main + `<tr class="detail-row" data-detail="${esc(r.runId)}"><td colspan="8">${detailHtml(r.runId)}</td></tr>` : main;
    }).join('')
      : '<tr><td colspan="8" class="empty" style="padding:1.2rem">No runs match these filters. Clear a filter or start a run from the Runner.</td></tr>';
    $('#res-shown').textContent = rows.length ? `Showing ${shown.length} of ${plural(rows.length, 'run')}` : '';
    $('#res-more').hidden = rows.length <= results.limit;
    renderResultsEvidence();
  }

  function evidenceUrl(value) {
    const raw = String(value && typeof value === 'object' ? (value.url || value.path || '') : (value || '')).trim();
    if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) {
      try { return new URL(raw).origin === location.origin ? raw : ''; } catch { return ''; }
    }
    if (/^\/?reports\//i.test(raw)) return `/${raw.replace(/^\//, '')}`;
    return '';
  }

  function renderResultsEvidence() {
    const grid = $('#res-evidence-grid');
    const meta = $('#res-evidence-meta');
    const badge = $('#res-evidence-badge');
    const openId = [...results.open][0];
    const target = (openId && results.rows.find((r) => r.runId === openId))
      || results.rows.find((r) => r.failed > 0 || r.issueCount > 0)
      || results.rows[0];
    if (!target) {
      meta.textContent = '';
      if (badge) { badge.className = 'badge-soft blue'; badge.textContent = 'Ready'; }
      grid.innerHTML = '<p class="empty">No runs available for evidence inspection.</p>';
      return;
    }
    meta.textContent = `${target.projectName} / ${target.suiteName} · ${fmtDate(target.startedAt)}`;
    if (!results.details.has(target.runId)) {
      if (target.failed > 0 || target.issueCount > 0) {
        grid.innerHTML = '<p class="empty">Loading failure snippets…</p>';
        api(`/api/runs/${encodeURIComponent(target.runId)}`)
          .then((d) => { results.details.set(target.runId, d); renderResultsEvidence(); })
          .catch(() => { grid.innerHTML = '<p class="empty">Could not load failure details.</p>'; });
      } else {
        if (badge) { badge.className = 'badge-soft blue'; badge.textContent = 'Clean'; }
        grid.innerHTML = '<p class="empty">No failures recorded in this run.</p>';
      }
      return;
    }
    const run = results.details.get(target.runId) || {};
    const failedCases = (run.cases || []).filter((c) => c.status === 'failed');
    const errorIssues = (run.issues || []).filter((i) => i.severity === 'error');
    const items = failedCases.length
      ? failedCases.map((c) => {
          const imgs = [...(Array.isArray(c.attachments) ? c.attachments : []), c.screenshot,
            ...((c.negative && c.negative.observedMessages) || []).map((m) => m.screenshot)]
            .map(evidenceUrl).filter(Boolean);
          return { title: c.name || c.caseId, msg: (c.error && c.error.message) || 'Test case failed', imgs };
        })
      : errorIssues.map((i) => ({ title: i.label || 'Error', msg: i.message || 'Execution error', imgs: [] }));
    const withImgs = items.filter((it) => it.imgs.length > 0).length;
    if (badge) {
      badge.className = withImgs ? 'badge-soft blue' : 'badge-soft';
      badge.textContent = withImgs ? `${withImgs} screenshot${withImgs === 1 ? '' : 's'}` : items.length ? 'No screenshots' : 'Clean';
    }
    grid.innerHTML = items.length ? items.slice(0, 8).map((it) => `<article class="evidence-card">
      <div class="evidence-card-head"><span class="evidence-card-title">${esc(it.title)}</span><span class="badge FAIL">FAIL</span></div>
      <span class="evidence-card-msg" title="${esc(it.msg)}">${esc(it.msg)}</span>
      ${it.imgs.length
        ? `<a class="evidence-thumb-link" href="${esc(it.imgs[0])}" target="_blank" rel="noopener"><img src="${esc(it.imgs[0])}" alt="Failure screenshot for ${esc(it.title)}" loading="lazy"></a>`
        : '<div class="evidence-placeholder"><span>No screenshot (API / non-UI)</span><span class="badge-soft">Text only</span></div>'}
    </article>`).join('') : '<p class="empty">No failures recorded for the selected project or run.</p>';
  }

  function detailHtml(runId) {
    const run = results.details.get(runId);
    if (!run) return '<div class="run-detail"><p class="empty">Loading run details…</p></div>';
    if (run.error) return `<div class="run-detail"><p class="error-text">${esc(run.error)}</p></div>`;
    const BADGE = { passed: 'PASS', failed: 'FAIL', skipped: 'SKIP' };
    const cases = (run.cases || []).map((c) => {
      const evidence = [...(Array.isArray(c.attachments) ? c.attachments : []), c.screenshot,
        ...((c.negative && c.negative.observedMessages) || []).map((m) => m.screenshot)]
        .map(evidenceUrl).filter(Boolean);
      return `<li>
        <span class="badge ${BADGE[c.status] || 'LOG'}">${BADGE[c.status] || '·'}</span>
        <span>${esc(c.name || c.caseId)}${c.tool && run.tool === 'both' ? ` <span class="tag">${esc(SHORT_TOOL[c.tool] || c.tool)}</span>` : ''}
          ${c.error && c.error.message ? `<span class="d-err">${esc(c.error.message)}</span>` : ''}
          ${c.negative && c.negative.expectedError ? `<span class="d-neg">Expected message: “${esc(c.negative.expectedError)}”${c.negative.matched === false ? ' · not matched' : ''}</span>` : ''}
          ${evidence.length ? `<span class="d-evidence">${evidence.map((src, i) => `<a href="${esc(src)}" target="_blank" rel="noopener">Evidence ${i + 1}</a><a class="d-evidence-thumb" href="${esc(src)}" target="_blank" rel="noopener"><img src="${esc(src)}" alt="Evidence for ${esc(c.name || c.caseId)}" loading="lazy"></a>`).join('')}</span>` : ''}</span>
        <span class="d-dur">${Number.isFinite(c.durationMs) ? `${(c.durationMs / 1000).toFixed(1)}s` : ''}</span>
      </li>`;
    }).join('');
    const issues = (run.issues || []).slice(0, 8).map((i) => `<li class="${esc(i.severity)}"><b>${esc(i.label || i.severity)}</b><span>${esc(i.message)}</span></li>`).join('');
    const steps = (run.steps || []).map((s) => `<li><span class="${s.exitCode === 0 ? 'ok' : 'bad'}">${s.exitCode === 0 ? '✓' : '✗'} exit ${esc(s.exitCode)}</span> · ${esc(s.command)}</li>`).join('');
    const cred = run.credential;
    return `<div class="run-detail">
      <div><h3>Cases</h3>${cases ? `<ul class="d-cases">${cases}</ul>` : `<p class="empty">No per-case results recorded (summary came from ${esc((run.summary && run.summary.source) || 'the exit code')}).</p>`}</div>
      <div>
        <h3>Issues</h3>${issues ? `<ul class="d-issues">${issues}</ul>` : '<p class="empty">No issues detected.</p>'}
        <h3>Commands</h3><ul class="d-steps">${steps || '<li>—</li>'}</ul>
        <div class="d-meta">
          ${cred && cred.username ? `<div>Signed in as ${esc(cred.username)} (${esc(cred.source)})</div>` : ''}
          ${cred && cred.rotation ? `<div>Password rotation: ${esc(cred.rotation.note || '')}</div>` : ''}
          ${run.environment && run.environment.machine ? `<div>Ran on ${esc(run.environment.machine)}</div>` : ''}
        </div>
      </div>
    </div>`;
  }

  async function toggleRun(runId) {
    if (results.open.has(runId)) { results.open.delete(runId); renderResultsTable(); return; }
    results.open.add(runId);
    renderResultsTable();
    if (!results.details.has(runId)) {
      try { results.details.set(runId, await api(`/api/runs/${encodeURIComponent(runId)}`)); } catch (err) { results.details.set(runId, { error: err.message }); }
      const row = document.querySelector(`tr[data-detail="${CSS.escape(runId)}"] td`);
      if (row) row.innerHTML = detailHtml(runId);
      renderResultsEvidence();
    }
  }

  $('#res-filters').addEventListener('input', () => { clearTimeout(historyTimer); historyTimer = setTimeout(loadHistory, 200); });
  $('#f-project').addEventListener('change', loadHistory);
  $('#res-filters').addEventListener('submit', (e) => e.preventDefault());
  $('#f-project').addEventListener('change', (e) => { $('#hdr-project').value = e.target.value; });
  $('#hdr-project').addEventListener('change', (e) => {
    if ($('#screen-results').hidden) return;
    $('#f-project').value = e.target.value;
    loadHistory();
  });
  $('#res-clear').addEventListener('click', () => {
    $('#res-filters').reset();
    $('#hdr-project').value = '';
    loadHistory();
  });
  $('#res-more').addEventListener('click', () => { results.limit += PAGE; renderResultsTable(); });
  document.querySelectorAll('.sort').forEach((b) => b.addEventListener('click', () => {
    const key = b.dataset.sort;
    results.sort = { key, dir: results.sort.key === key && results.sort.dir === 'desc' ? 'asc' : 'desc' };
    renderResultsTable();
  }));

  $('#res-rows').addEventListener('click', async (e) => {
    const reportBtn = e.target.closest('[data-report]');
    if (reportBtn) {
      reportBtn.textContent = 'Creating…';
      try {
        const r = await api(`/api/runs/${encodeURIComponent(reportBtn.dataset.report)}/report`, { method: 'POST' });
        const row = results.rows.find((x) => x.runId === reportBtn.dataset.report);
        if (row) { row.reportUrl = r.reportUrl; row.reportPath = r.reportPath; }
        reportBtn.outerHTML = `<a href="${esc(r.reportUrl)}" data-stop>Excel report</a>`;
      } catch (err) {
        reportBtn.textContent = err.message;
      }
      return;
    }
    if (e.target.closest('[data-stop], a, button')) return;
    const tr = e.target.closest('tr.run-row');
    if (tr) toggleRun(tr.dataset.run);
  });
  $('#res-rows').addEventListener('keydown', (e) => {
    const tr = e.target.closest('tr.run-row');
    if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleRun(tr.dataset.run); }
  });

  // ---------------------------------------------------------- boot
  (async () => {
    try {
      state.config = await api('/api/config');
    } catch (err) {
      document.querySelector('main').innerHTML = `<p class="error-text">Could not load configuration: ${esc(err.message)}</p>`;
      return;
    }
    syncEnvUi(state.config.environment.name);
    if (state.config.warnings.length) {
      const b = $('#config-warnings');
      b.hidden = false;
      b.innerHTML = `<strong>Config warnings:</strong> ${state.config.warnings.map(esc).join(' · ')}`;
    }
    const projOpts = state.config.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    $('#f-project').insertAdjacentHTML('beforeend', projOpts);
    $('#hdr-project').insertAdjacentHTML('beforeend', projOpts);
    renderToolSegment();
    // Small screens: shorten header project labels so the selector stays readable.
    const SHORT_NAME = { 'pulse-admin-press2india': 'Pulse Admin', 'bdl-fleet-management': 'BDL Fleet', 'automation-ecosystem': 'Automation Eco' };
    const shortProjectName = (p) => SHORT_NAME[p.id] || (p.name.length > 14 ? p.name.slice(0, 13).trimEnd() + '…' : p.name);
    const narrow = window.matchMedia('(max-width: 350px)');
    const small = window.matchMedia('(max-width: 560px)');
    const fitProjectLabels = () => {
      const sel = $('#hdr-project');
      [...sel.options].forEach((opt, i) => {
        if (i === 0) { opt.textContent = narrow.matches ? 'All' : 'All projects'; return; }
        const proj = (state.config.projects || []).find((p) => p.id === opt.value);
        if (proj) opt.textContent = small.matches ? shortProjectName(proj) : proj.name;
      });
      const cur = sel.options[sel.selectedIndex];
      const curProj = (state.config.projects || []).find((p) => p.id === (cur && cur.value));
      sel.title = curProj ? curProj.name : 'All projects';
    };
    fitProjectLabels();
    const onProjectFit = () => fitProjectLabels();
    (narrow.addEventListener ? narrow.addEventListener('change', onProjectFit) : narrow.addListener(onProjectFit));
    (small.addEventListener ? small.addEventListener('change', onProjectFit) : small.addListener(onProjectFit));
    $('#hdr-project').addEventListener('change', fitProjectLabels);
    tickClock();
    setInterval(tickClock, 15000);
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
