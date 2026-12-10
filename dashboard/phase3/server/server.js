'use strict';
/**
 * Local dashboard server. Binds to configured host (0.0.0.0 by default); non-loopback access requires a per-device key.
 *
 *   GET  /api/config                     projects, suites, cases, tools (no commands' secrets)
 *   GET  /api/overview                   stats, latest run, recent scenarios
 *   GET  /api/estimate?projectId&suiteId&tool&caseIds=a,b    ETA + pie breakdown
 *   GET  /api/credentials/status?projectId                  credential info without password
 *   POST /api/runs                       { projectId, suiteId, tool, caseIds[] } -> start
 *   POST /api/runs/current/stop
 *   GET  /api/runs/current               live snapshot
 *   GET  /api/stream                     Server-Sent Events: status | log | issue | tick | finished
 *   GET  /api/history?projectId&suiteId&tool&status&from&to&q
 *   GET  /api/runs/:runId                full run JSON
 *   POST /api/runs/:runId/report         (re)generate Excel report for one run
 *   GET  /api/export?format=csv|xlsx&... download filtered history
 *   GET  /reports/...                    generated report files
 *   POST /api/auth/login|logout, GET /api/auth/me   sign-in endpoints (auth.js)
 *   (Stage 3 gate: everything except the login allowlist needs a session;
 *    expired sessions renew mid-run; DASHBOARD_AUTH_DISABLED=1 bypasses)
 *   POST /api/config/reload
 *
 * LAN mode (phones on the same Wi-Fi): `node server.js --lan` or DASHBOARD_LAN=1.
 * Other devices need the recovery/first-authorization link printed at startup once per browser profile.
 *   GET  /api/system/status              branch, Appium, ADB, locks, HANDOFF digest (read-only; server/system-status.js)
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const express = require('express');

const { loadConfig } = require('../src/config');
const hist = require('../src/eta-and-history');
const creds = require('../src/credential-sync');
const { generateProjectReport, exportHistory } = require('../src/excel-reporter');
const { RunManager } = require('../src/runner');
const { mountAuth } = require('./auth');
const { projectAllowed, assertProductionReady } = require('../src/environment');

const CONFIG_PATH = process.env.ECOSYSTEM_CONFIG || path.resolve(__dirname, '..', 'ecosystem.config.json');
let config = loadConfig(CONFIG_PATH);
assertProductionReady(config);
const runner = new RunManager(config);

const app = express();
const { setupLanAccess } = require('./lan-access');
const LAN = process.argv.includes('--lan') || process.env.DASHBOARD_LAN === '1';
// Must run before static files and API routes so every LAN request is checked.
const lanAccess = setupLanAccess(app, { configHost: config.server.host, port: config.server.port, lan: LAN, preferredLanIp: config.server.preferredLanIp });
app.use(express.json({ limit: '1mb' }));
const auth = mountAuth(app, { isRunActive: () => runner.isRunning() });
app.use(auth.requireAuth); // Stage 3 gate (login allowlist inside auth.js); mountAuth routes above stay reachable
app.get('/api/health', (req, res) => res.json({ // unauthenticated launcher readiness probe (allowlisted)
  ok: true, gate: true, environment: { name: config.environment && config.environment.name },
}));
require('./system-status').mountSystemStatus(app, { getConfig: () => config, runner }); // read-only status for top-bar pills
app.use(express.static(path.resolve(__dirname, '..', 'public')));
app.use('/reports', (req, res, next) => express.static(config.paths.reportsDir)(req, res, next));

// ------------------------------------------------------------ helpers

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message });
});

function selectionFrom(q) {
  return {
    projectId: q.projectId,
    suiteId: q.suiteId,
    tool: q.tool,
    caseIds: Array.isArray(q.caseIds) ? q.caseIds : q.caseIds ? String(q.caseIds).split(',').filter(Boolean) : [],
  };
}

const history = () => hist.loadHistory(config.paths.historyDir);

function reportUrl(p) {
  if (!p) return null;
  const rel = path.relative(config.paths.reportsDir, p);
  return rel.startsWith('..') ? null : `/reports/${rel.split(path.sep).map(encodeURIComponent).join('/')}`;
}

/** Config for the browser: drop command strings and compiled regexes. */
function publicConfig() {
  return {
    environment: config.environment,
    tools: Object.fromEntries(Object.entries(config.tools).map(([id, t]) => [id, { label: t.label || id, composite: t.composite || null }])),
    projects: config.projects.filter((p) => projectAllowed(p, config.environment)).map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description || '',
      suites: (p.suites || []).map((s) => ({
        id: s.id,
        name: s.name,
        allowedTools: s.allowedTools || [],
        rotatesCredential: !!s.rotatesCredential,
        cases: (s.cases || []).map((c) => ({ id: c.id, name: c.name, negative: !!c.negative, tags: c.tags || [], addedAt: c.addedAt || null })),
      })),
    })),
    warnings: config._warnings || [],
  };
}

// ------------------------------------------------------------ SSE

const clients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}
runner.on('status', (s) => broadcast('status', s));
runner.on('log', (l) => broadcast('log', l));
runner.on('issue', (i) => broadcast('issue', i));
runner.on('finished', (s) => broadcast('finished', { ...s, reportUrl: reportUrl(s.reportPath), logs: [] }));
setInterval(() => {
  if (!runner.isRunning()) return;
  const s = runner.snapshot({ logTail: 0 });
  broadcast('tick', { runId: s.runId, elapsedSec: s.elapsedSec, remainingSec: s.remainingSec, progress: s.progress, stepIndex: s.stepIndex, steps: s.steps, evidence: s.evidence });
}, 1000);

app.get('/api/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(`event: hello\ndata: ${JSON.stringify(runner.snapshot())}\n\n`);
  clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
});

// ------------------------------------------------------------ API

app.get('/api/config', (req, res) => res.json(publicConfig()));

app.post('/api/config/reload', wrap((req, res) => {
  const next = loadConfig(CONFIG_PATH, { environmentName: config.environment.name });
  runner.setConfig(next);
  config = next;
  res.json({ ok: true, warnings: config._warnings });
}));

app.post('/api/environment', wrap((req, res) => {
  if (runner.isBusy()) return res.status(409).json({ error: 'Environment cannot change while a dashboard run is active.' });
  const requested = String((req.body || {}).environment || '').toLowerCase();
  if (!['dev', 'test', 'prod'].includes(requested)) return res.status(400).json({ error: 'Choose dev, test, or prod.' });
  const next = loadConfig(CONFIG_PATH, { environmentName: requested });
  assertProductionReady(next);
  runner.setConfig(next);
  config = next;
  res.json({ ok: true, environment: config.environment, config: publicConfig() });
}));

app.get('/api/overview', wrap((req, res) => {
  const h = history();
  const stats = hist.overviewStats(h, { days: Number(req.query.days) || 7 });
  if (stats.lastRun) stats.lastRun.reportUrl = reportUrl(stats.lastRun.reportPath);
  res.json({
    stats,
    recentScenarios: hist.recentScenarios({ ...config, projects: config.projects.filter((p) => projectAllowed(p, config.environment)) }, 6),
    current: runner.isRunning() ? runner.snapshot({ logTail: 0 }) : null,
  });
}));

app.get('/api/estimate', wrap((req, res) => {
  const sel = selectionFrom(req.query);
  const h = history();
  res.json({
    eta: hist.estimateEta(h, sel, config),
    breakdown: hist.statusBreakdown(h, sel, config, { mode: req.query.mode === 'all' ? 'all' : 'latest' }),
  });
}));

app.get('/api/credentials/status', wrap(async (req, res) => {
  const project = config.projects.find((p) => p.id === req.query.projectId);
  if (!project) return res.status(404).json({ error: 'Unknown project.' });
  const suite = (project.suites || []).find((s) => s.id === req.query.suiteId);
  res.json(await creds.describeCredential(project.id, {
    workbookPath: config.paths.credentialWorkbook,
    pendingFile: config.paths.pendingCredentials,
    role: (suite && suite.credentialRole) || 'default',
    sheet: project.credentialSheet,
    ...creds.sourceOptions(project, CONFIG_PATH), // project-info.csv when credentialSource is "project-info"
  }));
}));

app.post('/api/runs', wrap(async (req, res) => {
  try {
    res.status(202).json(await runner.start(selectionFrom(req.body || {})));
  } catch (err) {
    res.status(runner.isBusy() ? 409 : 400).json({ error: err.message });
  }
}));

app.post('/api/runs/current/stop', (req, res) => res.json({ stopping: runner.stop() }));

app.get('/api/runs/current', (req, res) => {
  const s = runner.snapshot({ logTail: 500 });
  res.json({ ...s, reportUrl: reportUrl(s.reportPath) });
});

app.get('/api/history', wrap((req, res) => {
  const rows = hist.filterHistory(history(), req.query).map((r) => ({ ...hist.toHistoryRow(r), reportUrl: reportUrl(r.reportPath) }));
  res.json({ rows });
}));

app.get('/api/runs/:runId', wrap((req, res) => {
  const run = hist.getRun(config.paths.historyDir, req.params.runId);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  res.json({ ...run, reportUrl: reportUrl(run.reportPath) });
}));

app.post('/api/runs/:runId/report', wrap(async (req, res) => {
  const run = hist.getRun(config.paths.historyDir, req.params.runId);
  if (!run) return res.status(404).json({ error: 'Run not found.' });
  run.reportPath = await generateProjectReport(run, { outDir: config.paths.reportsDir });
  hist.saveRun(run, config.paths.historyDir);
  res.json({ reportPath: run.reportPath, reportUrl: reportUrl(run.reportPath) });
}));

app.get('/api/export', wrap(async (req, res) => {
  const rows = hist.filterHistory(history(), req.query).map(hist.toHistoryRow);
  const format = req.query.format === 'xlsx' ? 'xlsx' : 'csv';
  const file = await exportHistory(rows, { format, outDir: path.join(config.paths.reportsDir, 'exports') });
  res.download(file, path.basename(file));
}));

// AI Triage in the Command Center (phase 6.10): classification lives here,
// backed by the assistant's single triage implementation (assistant/triage.py,
// shared triage-cache.json). Read-only: never patches or reruns tests — the
// chatbot is only the destination when a user chooses to patch a script case.
app.get('/api/ai-triage', wrap((req, res) => {
  const allowed = ['local-sandbox', 'pulse-admin-press2india', 'automation-ecosystem'];
  const project = String(req.query.projectId || 'automation-ecosystem');
  if (!allowed.includes(project)) return res.status(400).json({ error: 'Project outside AI triage scope.', allowed });
  const assistantDir = path.resolve(__dirname, '..', '..', '..', 'assistant');
  const venvPy = path.join(assistantDir, '.venv', 'Scripts', 'python.exe');
  const py = fs.existsSync(venvPy) ? venvPy : 'python';
  const code = [
    'import json,sys',
    'sys.path.insert(0,sys.argv[1])',
    'import triage,tools',
    'p=sys.argv[2]',
    't=triage.triage_failures(p)',
    "print(json.dumps({'triage':t,'summary':tools.parse_latest_report('all'),'stats':triage.failure_stats(p,t.get('failedCases') or [])}))",
  ].join('\n');
  execFile(py, ['-c', code, assistantDir, project], { timeout: 600000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) return res.status(502).json({ error: 'AI triage unavailable: ' + String(stderr || err.message).slice(-300) });
    try { res.json(JSON.parse(String(stdout).trim().split(/\n/).pop())); }
    catch (e) { res.status(502).json({ error: 'AI triage returned invalid output.' }); }
  });
}));

// ------------------------------------------------------------ start

const { port } = config.server;
const host = lanAccess.host;
const server = app.listen(port, host, () => {
  console.log(`Local dashboard: http://127.0.0.1:${port}`);
  console.log(`Environment: ${config.environment.name} (data scope: ${config.environment.dataScope})`);
  console.log(`Persistent run/report/credential data: ${config.paths.environmentRoot}`);
  if (lanAccess.lan) {
    console.log('Phone dashboard URLs (use the Wi-Fi/Ethernet address for this PC):');
    if (!lanAccess.addresses.length) console.log('  (no private IPv4 address found; check Wi-Fi/Ethernet, or set DASHBOARD_LAN_INCLUDE_VIRTUAL=1)');
    for (const address of lanAccess.addresses) {
      console.log(`  LAN URL: ${address.url}  (${address.name})`);
      console.log(`  First-time or recovery authorization link: ${address.accessUrl}`);
    }
    console.log('After authorizing a browser once, use/bookmark the plain LAN URL; the browser cookie lasts one year.');
    console.log(`Access key stored in ${lanAccess.keyFile}. Keep the authorization link private.`);
  }
  const infoProjects = config.projects.filter((p) => p.credentialSource === creds.PROJECT_INFO).map((p) => p.id);
  if (infoProjects.length) console.log(`Credentials from project-info.csv: ${infoProjects.join(', ')}`);
  if (!fs.existsSync(config.paths.credentialWorkbook)) {
    console.log('No credential workbook yet. Run "npm run sample:credentials" to create a template.');
  }
});
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') console.error(`Port ${port} is in use. Change server.port in ecosystem.config.json.`);
  else console.error(err);
  process.exit(1);
});

module.exports = { app };
