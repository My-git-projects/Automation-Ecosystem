let history = [];
const charts = {};
const $ = (id) => document.getElementById(id);
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const PALETTE = ['#2f5fd0', '#d6453d', '#e0a22b', '#1f9d6b', '#8a5cd6', '#667085'];

async function load() {
  try {
    const res = await fetch('data/history.json?t=' + Date.now());
    history = await res.json();
  } catch (e) { history = []; }
  const cur = $('project').value || 'All Projects';
  const names = ['All Projects', ...new Set(history.map((r) => r.projectName))];
  $('project').replaceChildren(...names.map((n) => new Option(n, n)));
  $('project').value = names.includes(cur) ? cur : 'All Projects';
  render();
}

function filtered() {
  const p = $('project').value, pf = $('platform').value;
  return history.filter((r) => (p === 'All Projects' || r.projectName === p) && (pf === 'All' || r.platform === pf));
}

function render() {
  const runs = filtered();
  const total = runs.reduce((s, r) => s + r.total, 0);
  const passed = runs.reduce((s, r) => s + r.passed, 0);
  const failed = runs.reduce((s, r) => s + r.failed, 0);
  const cats = {};
  runs.forEach((r) => r.tests.forEach((t) => { if (t.status === 'failed') cats[t.errorCategory] = (cats[t.errorCategory] || 0) + 1; }));
  const top = Object.entries(cats).sort((a, b) => b[1] - a[1])[0];

  const kpis = [
    ['Total runs', runs.length, ''],
    ['Pass rate', total ? ((passed / total) * 100).toFixed(1) + '%' : '–', ''],
    ['Total failures', failed, ''],
    ['Top error category', top ? top[0] + ' (' + top[1] + ')' : 'None', 'small'],
  ];
  $('kpis').replaceChildren(...kpis.map(([label, val, cls]) => {
    const d = document.createElement('div'); d.className = 'kpi';
    const b = document.createElement('b'); b.textContent = val; if (cls) b.className = cls;
    const s = document.createElement('span'); s.textContent = label;
    d.append(b, s); return d;
  }));

  const recent = runs.slice(-15);
  draw('runs', 'bar', {
    labels: recent.map((r) => r.projectName + ' ' + r.timestamp.slice(5, 10)),
    datasets: [
      { label: 'Passed', data: recent.map((r) => r.passed), backgroundColor: css('--pass') },
      { label: 'Failed', data: recent.map((r) => r.failed), backgroundColor: css('--fail') },
      { label: 'Skipped', data: recent.map((r) => r.skipped), backgroundColor: css('--skip') },
    ],
  }, { scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0 } } } });

  const keys = Object.keys(cats);
  draw('errors', 'doughnut', {
    labels: keys.length ? keys : ['No failures'],
    datasets: [{ data: keys.length ? keys.map((k) => cats[k]) : [1], backgroundColor: keys.length ? PALETTE : [css('--line')] }],
  }, { plugins: { legend: { position: 'bottom' } } });

  renderTable(runs);
}

function draw(id, type, data, options) {
  if (charts[id]) charts[id].destroy();
  Chart.defaults.color = css('--mute');
  charts[id] = new Chart($(id), { type, data, options: { responsive: true, maintainAspectRatio: false, ...options } });
}

function renderTable(runs) {
  const body = $('table').tBodies[0];
  body.replaceChildren();
  const rows = [];
  runs.slice().reverse().forEach((r) => r.tests.forEach((t) => rows.push([r, t])));
  if (!rows.length) {
    const td = body.insertRow().insertCell(); td.colSpan = 5; td.className = 'empty';
    td.textContent = 'No runs match these filters. Run npm run test:run to add data.'; return;
  }
  rows.forEach(([r, t]) => {
    const tr = body.insertRow();
    [r.projectName + ' (' + r.platform + ')', r.timestamp.slice(0, 16).replace('T', ' '), t.suite + ' – ' + t.title, t.status, (t.durationMs / 1000).toFixed(1) + 's']
      .forEach((c, i) => { const td = tr.insertCell(); td.textContent = c; if (i === 3) td.className = 's-' + t.status; });
    if (t.status !== 'failed') return;
    tr.className = 'fail'; tr.tabIndex = 0; tr.setAttribute('aria-expanded', 'false');
    const toggle = () => {
      const nx = tr.nextElementSibling;
      if (nx && nx.classList.contains('drawer')) { nx.remove(); tr.setAttribute('aria-expanded', 'false'); return; }
      const d = document.createElement('tr'); d.className = 'drawer';
      const td = d.insertCell(); td.colSpan = 5;
      const h = document.createElement('h3'); h.textContent = t.errorCategory;
      const m = document.createElement('pre'); m.textContent = t.errorMessage;
      const s = document.createElement('pre'); s.textContent = t.stack || 'No stack trace recorded.';
      td.append(h, m, s); tr.after(d); tr.setAttribute('aria-expanded', 'true');
    };
    tr.addEventListener('click', toggle);
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  });
}

$('project').addEventListener('change', render);
$('platform').addEventListener('change', render);
$('refresh').addEventListener('click', load);
load();
