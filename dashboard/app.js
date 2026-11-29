let history = [];
let catalog = { projects: [] };
let activeType = 'both';
const $ = (id) => document.getElementById(id);

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function text(value, fallback) {
  return value === undefined || value === null || value === '' ? (fallback || 'Not recorded') : String(value);
}

function statusOf(value) {
  const s = String(value || '').toLowerCase();
  if (['passed', 'expected', 'flaky', 'success'].includes(s)) return 'passed';
  if (['failed', 'unexpected', 'timedout', 'timed_out'].includes(s)) return 'failed';
  return 'review';
}

function testMetadata(run, testCase) {
  const projects = catalog.projects || [];
  const project = projects.find((p) => p.id === run.projectId) || projects.find((p) => p.name === run.projectName);
  const suiteName = String(testCase.suite || '').replace(/\\/g, '/').split('/').pop();
  const configured = project && project.suites && project.suites[suiteName] || {};
  return {
    module: testCase.module || configured.module || suiteName.replace(/\.(spec|test)\.[^.]+$/i, '').replace(/[-_]/g, ' ') || 'Unassigned',
    type: String(testCase.testType || configured.type || (/performance|lighthouse|a11y|accessibility|vitals|load/i.test(suiteName) ? 'non-functional' : 'functional')).toLowerCase(),
    method: testCase.method || configured.method || 'Playwright assertions',
    dataUsed: testCase.dataUsed || configured.dataUsed || 'Not recorded in the test report',
  };
}

function normalizeRun(run) {
  const tests = (run.tests || []).map((t) => {
    const attempts = Array.isArray(t.attempts) && t.attempts.length
      ? t.attempts.map((a, index) => ({
        number: Number(a.number || index + 1),
        label: a.label || (index === 0 ? 'Initial' : 'Retest ' + index),
        status: statusOf(a.status),
        durationMs: Number(a.durationMs || 0),
        errorCategory: a.errorCategory || '',
        errorMessage: a.errorMessage || '',
      }))
      : [{ number: 1, label: 'Initial', status: statusOf(t.status), durationMs: Number(t.durationMs || 0), errorCategory: t.errorCategory || '', errorMessage: t.errorMessage || '' }];
    const metadata = testMetadata(run, t);
    const status = statusOf(t.status || attempts[attempts.length - 1].status);
    let concerns = Array.isArray(t.raisedConcerns) ? t.raisedConcerns.slice() : [];
    if (!concerns.length && status === 'failed') concerns = [t.errorCategory || 'Failure needs investigation'];
    if (!concerns.length && status === 'review') concerns = [t.reviewReason || 'Outcome needs review'];
    if (!concerns.length && attempts.some((a) => a.status === 'failed') && status === 'passed') concerns = ['Passed after a failed attempt; review the retest'];
    return { ...t, ...metadata, status, attempts, raisedConcerns: concerns };
  });
  return { ...run, tests };
}

function formatDate(value, options) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Date unavailable' : new Intl.DateTimeFormat(undefined, options).format(date);
}

function updateClock() {
  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  $('greeting').textContent = greeting;
  $('welcome-title').textContent = greeting + '.';
  $('clock').textContent = formatDate(now, { hour: 'numeric', minute: '2-digit' });
  $('date').textContent = formatDate(now, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

async function load() {
  $('updated-at').textContent = 'Refreshing run data…';
  try {
    const [historyResponse, catalogResponse] = await Promise.all([
      fetch('data/history.json?t=' + Date.now()),
      fetch('data/catalog.json?t=' + Date.now()),
    ]);
    const [historyData, catalogData] = await Promise.all([historyResponse.json(), catalogResponse.json()]);
    catalog = catalogData && Array.isArray(catalogData.projects) ? catalogData : { projects: [] };
    history = (Array.isArray(historyData) ? historyData : []).map(normalizeRun);
  } catch (error) {
    history = [];
    catalog = { projects: [] };
    $('updated-at').textContent = 'Could not load local run data';
  }
  populateProjects();
  render();
}

function populateProjects() {
  const selected = $('project').value || 'all';
  const items = new Map();
  (catalog.projects || []).forEach((p) => items.set(p.id, { id: p.id, name: p.name }));
  history.forEach((r) => {
    const id = r.projectId || r.projectName || 'unmapped';
    if (!items.has(id)) items.set(id, { id, name: r.projectName || 'Unmapped tests' });
  });
  const options = [new Option('All projects', 'all'), ...Array.from(items.values()).map((p) => new Option(p.name, p.id))];
  $('project').replaceChildren(...options);
  $('project').value = selected === 'all' || items.has(selected) ? selected : 'all';
}

function projectRuns() {
  const project = $('project').value;
  return history.filter((r) => project === 'all' || (r.projectId || r.projectName || 'unmapped') === project);
}

function typedCases(runs) {
  const type = activeType;
  return runs.flatMap((run) => run.tests.map((testCase) => ({ run, testCase })))
    .filter(({ testCase }) => type === 'both' || testCase.type === type);
}

function populateModuleAndIteration(runs) {
  const currentModule = $('module').value || 'all';
  const typed = typedCases(runs);
  const moduleNames = [...new Set(typed.map(({ testCase }) => testCase.module))].sort((a, b) => a.localeCompare(b));
  $('module').replaceChildren(new Option('All modules', 'all'), ...moduleNames.map((name) => new Option(name, name)));
  $('module').value = moduleNames.includes(currentModule) ? currentModule : 'all';

  const currentIteration = $('iteration').value || 'all';
  const attempts = new Map();
  typed.forEach(({ testCase }) => testCase.attempts.forEach((attempt) => attempts.set(String(attempt.number), attempt.label)));
  const sorted = [...attempts.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
  $('iteration').replaceChildren(new Option('All attempts', 'all'), ...sorted.map(([value, label]) => new Option(label, value)));
  $('iteration').value = attempts.has(currentIteration) ? currentIteration : 'all';
}

function visibleCases(runs) {
  const needle = $('search').value.trim().toLowerCase();
  const iteration = $('iteration').value;
  const module = $('module').value;
  const rows = [];
  typedCases(runs).forEach(({ run, testCase }) => {
    if (module !== 'all' && testCase.module !== module) return;
    const matches = testCase.attempts.filter((a) => iteration === 'all' || String(a.number) === iteration);
    if (!matches.length) return;
    const attempt = iteration === 'all' ? null : matches[0];
    const row = { run, testCase, attempt, status: attempt ? attempt.status : testCase.status };
    const haystack = [testCase.title, testCase.suite, testCase.module, testCase.type, ...testCase.raisedConcerns, testCase.errorMessage].join(' ').toLowerCase();
    if (needle && !haystack.includes(needle)) return;
    rows.push(row);
  });
  return rows;
}

function statusCounts(rows) {
  return rows.reduce((acc, row) => { acc[row.status] = (acc[row.status] || 0) + 1; return acc; }, { passed: 0, failed: 0, review: 0 });
}

function render() {
  const runs = projectRuns();
  populateModuleAndIteration(runs);
  const rows = visibleCases(runs);
  const counts = statusCounts(rows);
  const total = rows.length;
  const passRate = total ? Math.round((counts.passed / total) * 100) + '%' : '–';
  const metrics = [
    ['Cases checked', total, 'In the selected view', ''],
    ['Passed', counts.passed, passRate + ' pass rate', 'pass'],
    ['Failed', counts.failed, 'Require investigation', 'fail'],
    ['Needs review', counts.review, 'Skipped or unclear outcome', 'review'],
  ];
  $('kpis').replaceChildren(...metrics.map(([label, value, note, kind]) => {
    const card = node('article', 'kpi ' + kind);
    card.append(node('span', 'kpi-label', label), node('strong', 'kpi-value', value), node('span', 'kpi-note', note));
    return card;
  }));
  $('case-count').textContent = total + (total === 1 ? ' case in view' : ' cases in view');
  $('visible-count').textContent = total + ' result' + (total === 1 ? '' : 's');
  const selectedRuns = new Set(rows.map((row) => row.run.runId));
  const shownRuns = runs.filter((run) => selectedRuns.has(run.runId));
  $('sample-badge').hidden = !shownRuns.some((run) => run.sample);
  const latest = shownRuns.map((r) => r.timestamp).filter(Boolean).sort().pop();
  $('updated-at').textContent = latest ? 'Latest run ' + formatDate(latest, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : (history.length ? 'No runs match this view' : 'Waiting for run data');
  renderRuns(rows);
  renderConcerns(rows);
  renderModules(rows);
  renderTable(rows);
}

function renderRuns(rows) {
  const host = $('run-list');
  host.replaceChildren();
  const grouped = new Map();
  rows.forEach((row) => {
    if (!grouped.has(row.run.runId)) grouped.set(row.run.runId, { run: row.run, rows: [] });
    grouped.get(row.run.runId).rows.push(row);
  });
  const latest = [...grouped.values()].sort((a, b) => String(b.run.timestamp).localeCompare(String(a.run.timestamp))).slice(0, 5);
  if (!latest.length) { host.append(node('div', 'quiet-state', 'No run history for this selection yet.')); return; }
  latest.forEach(({ run, rows: runRows }) => {
    const counts = statusCounts(runRows);
    const total = runRows.length || 1;
    const item = node('div', 'run-item');
    const name = node('div', 'run-name');
    name.append(node('strong', '', text(run.iterationLabel, 'Run') + ' · ' + text(run.projectName, 'Project')),
      node('span', '', [text(run.runner, run.platform || 'Test run'), run.timestamp ? formatDate(run.timestamp, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''].filter(Boolean).join(' · ')));
    const track = node('div', 'run-track');
    [['bar-pass', counts.passed], ['bar-fail', counts.failed], ['bar-review', counts.review]].forEach(([cls, value]) => {
      if (!value) return;
      const bar = node('span', cls); bar.style.width = (Number(value) / total * 100) + '%'; track.append(bar);
    });
    const tally = node('div', 'run-counts');
    tally.append(node('b', '', counts.passed + ' pass'), document.createTextNode(' · ' + counts.failed + ' fail · ' + counts.review + ' review'));
    item.append(name, track, tally); host.append(item);
  });
}

function concernFor(row) {
  const { testCase, attempt, status } = row;
  if (attempt && attempt.status === 'failed') return [{ title: attempt.errorCategory || 'Failure needs investigation', detail: attempt.errorMessage || 'Failed during this test attempt.', kind: 'failed' }];
  if (attempt && attempt.status === 'review') return [{ title: 'Outcome needs review', detail: attempt.errorMessage || 'This attempt was skipped or has no conclusive result.', kind: 'review' }];
  if (testCase.raisedConcerns.length) return testCase.raisedConcerns.map((item) => ({ title: typeof item === 'string' ? item : item.title || 'Raised concern', detail: typeof item === 'string' ? (testCase.errorMessage || 'Review this case history.') : item.detail || testCase.errorMessage || '', kind: status === 'review' ? 'review' : 'failed' }));
  if (status === 'failed') return [{ title: testCase.errorCategory || 'Failure needs investigation', detail: testCase.errorMessage || 'The case failed.', kind: 'failed' }];
  if (status === 'review') return [{ title: 'Outcome needs review', detail: testCase.reviewReason || 'This case was skipped or inconclusive.', kind: 'review' }];
  return [];
}

function renderConcerns(rows) {
  const host = $('concerns'); host.replaceChildren();
  const concerns = rows.flatMap((row) => concernFor(row).map((concern) => ({ ...concern, row })));
  $('concern-count').textContent = concerns.length;
  if (!concerns.length) { host.append(node('div', 'quiet-state', 'No concerns raised for the current view.')); return; }
  concerns.slice(0, 6).forEach(({ title, detail, kind, row }) => {
    const item = node('div', 'concern-item ' + (kind === 'review' ? 'review' : ''));
    item.append(node('span', 'concern-icon', kind === 'review' ? '?' : '!'));
    const copy = node('div');
    copy.append(node('strong', '', title), node('span', '', row.testCase.title + ' · ' + row.testCase.module));
    if (detail) copy.append(node('span', '', detail));
    item.append(copy); host.append(item);
  });
  if (concerns.length > 6) host.append(node('div', 'subtle', '+' + (concerns.length - 6) + ' more concerns in the case list'));
}

function renderModules(rows) {
  const host = $('modules'); host.replaceChildren();
  const grouped = new Map();
  rows.forEach((row) => {
    const name = row.testCase.module || 'Unassigned';
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name).push(row);
  });
  if (!grouped.size) { host.append(node('div', 'quiet-state', 'Module evidence appears here when test results are available.')); return; }
  [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0])).forEach(([name, cases]) => {
    const stats = statusCounts(cases);
    const methods = [...new Set(cases.map((r) => r.testCase.method))];
    const data = [...new Set(cases.map((r) => r.testCase.dataUsed))];
    const concerns = cases.flatMap(concernFor);
    const card = node('article', 'module-card');
    const top = node('div', 'module-top');
    const title = node('div'); title.append(node('h3', '', name), node('p', '', [...new Set(cases.map((r) => r.testCase.type))].map(typeLabel).join(' + ') + ' coverage'));
    top.append(title, node('span', 'module-total', cases.length + (cases.length === 1 ? ' case' : ' cases')));
    const statsLine = node('div', 'module-stats');
    statsLine.append(node('span', '', 'Passed '), node('b', '', stats.passed), node('span', '', 'Failed '), node('b', '', stats.failed), node('span', '', 'Review '), node('b', '', stats.review));
    card.append(top, statsLine,
      field('How it was tested', methods.join(' · ')),
      field('Data used', data.join(' · ')),
      field('Raised concerns', concerns.length ? concerns.map((c) => c.title).join(' · ') : 'None in this selection', concerns.length ? 'concern-text' : ''));
    host.append(card);
  });
}

function field(label, value, className) {
  const wrap = node('div', 'module-field ' + (className || ''));
  wrap.append(node('strong', '', label), node('p', '', text(value)));
  return wrap;
}

function typeLabel(type) { return type === 'non-functional' ? 'Non-functional' : 'Functional'; }
function outcomeLabel(status) { return status === 'passed' ? 'Passed' : status === 'failed' ? 'Failed' : 'Needs review'; }
function statusClass(status) { return status === 'passed' ? 'passed' : status === 'failed' ? 'failed' : 'review'; }

function renderTable(rows) {
  const body = $('table').tBodies[0]; body.replaceChildren();
  $('empty-state').hidden = rows.length > 0;
  $('table').hidden = rows.length === 0;
  rows.slice().sort((a, b) => String(b.run.timestamp).localeCompare(String(a.run.timestamp))).forEach((row) => {
    const { run, testCase, attempt, status } = row;
    const tr = node('tr', 'case-row');
    const caseCell = tr.insertCell();
    const toggle = node('button', 'case-toggle', text(testCase.title, 'Untitled test'));
    toggle.type = 'button'; toggle.setAttribute('aria-expanded', 'false');
    const sub = node('span', 'case-sub', text(testCase.suite, 'Test spec') + ' · ' + text(run.runner, run.platform || 'run'));
    caseCell.append(toggle, sub);
    tr.insertCell().append(node('span', 'module-tag', testCase.module));
    tr.insertCell().append(node('span', 'type-tag ' + (testCase.type === 'non-functional' ? 'non-functional' : ''), typeLabel(testCase.type)));
    const attemptsCell = tr.insertCell();
    const attemptsHost = node('div', 'attempts');
    (attempt ? [attempt] : testCase.attempts).forEach((a) => {
      const cls = a.status === 'passed' ? 'pass' : a.status === 'failed' ? 'fail' : 'review';
      attemptsHost.append(node('span', 'attempt-chip ' + cls, a.label + ' · ' + outcomeLabel(a.status)));
    });
    attemptsCell.append(attemptsHost);
    tr.insertCell().append(node('span', 'status-pill ' + statusClass(status), outcomeLabel(status)));
    const duration = attempt ? attempt.durationMs : Number(testCase.durationMs || 0);
    tr.insertCell().textContent = duration ? (duration / 1000).toFixed(1) + 's' : '—';
    body.append(tr);
    toggle.addEventListener('click', () => {
      const next = tr.nextElementSibling;
      if (next && next.classList.contains('row-detail')) { next.remove(); toggle.setAttribute('aria-expanded', 'false'); return; }
      const details = node('tr', 'row-detail'); const td = details.insertCell(); td.colSpan = 6;
      const grid = node('div', 'detail-grid');
      grid.append(detailField('How it was tested', testCase.method), detailField('Data used', testCase.dataUsed), detailField('Iteration', text(run.iterationLabel, 'Run') + ' · ' + (attempt ? attempt.label : 'All attempts')));
      td.append(grid);
      const concernItems = concernFor(row);
      if (concernItems.length) {
        concernItems.forEach((c) => td.append(node('div', 'detail-concern', c.title + (c.detail ? ': ' + c.detail : ''))));
      }
      tr.after(details); toggle.setAttribute('aria-expanded', 'true');
    });
  });
}

function detailField(label, value) {
  const wrap = node('div'); wrap.append(node('strong', '', label), node('p', '', text(value))); return wrap;
}

document.querySelectorAll('[data-type]').forEach((button) => button.addEventListener('click', () => {
  activeType = button.dataset.type;
  document.querySelectorAll('[data-type]').forEach((item) => item.setAttribute('aria-pressed', String(item === button)));
  render();
}));
$('project').addEventListener('change', render);
$('module').addEventListener('change', render);
$('iteration').addEventListener('change', render);
$('search').addEventListener('input', render);
$('refresh').addEventListener('click', load);
updateClock();
setInterval(updateClock, 15000);
load();
