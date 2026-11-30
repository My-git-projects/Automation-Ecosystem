'use strict';
/**
 * Local dashboard server. Binds to 127.0.0.1 only.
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
 *   POST /api/config/reload
 *   GET  /api/system/status              branch, Appium, ADB, locks, HANDOFF digest (read-only; server/system-status.js)
 */
const path = require('path');
const fs = require('fs');
const express = require('express');

const { loadConfig } = require('../src/config');
const hist = require('../src/eta-and-history');
const creds = require('../src/credential-sync');
const { generateProjectReport, exportHistory } = require('../src/excel-reporter');
const { RunManager } = require('../src/runner');

const CONFIG_PATH = process.env.ECOSYSTEM_CONFIG || path.resolve(__dirname, '..', 'ecosystem.config.json');
let config = loadConfig(CONFIG_PATH);
const runner = new RunManager(config);

const app = express();
app.use(express.json({ limit: '1mb' }));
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
    tools: Object.fromEntries(Object.entries(config.tools).map(([id, t]) => [id, { label: t.label || id, composite: t.composite || null }])),
    projects: config.projects.map((p) => ({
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
  broadcast('tick', { runId: s.runId, elapsedSec: s.elapsedSec, remainingSec: s.remainingSec, progress: s.progress, stepIndex: s.stepIndex, steps: s.steps });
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
  const next = loadConfig(CONFIG_PATH);
  runner.setConfig(next);
  config = next;
  res.json({ ok: true, warnings: config._warnings });
}));

app.get('/api/overview', wrap((req, res) => {
  const h = history();
  const stats = hist.overviewStats(h, { days: Number(req.query.days) || 7 });
  if (stats.lastRun) stats.lastRun.reportUrl = reportUrl(stats.lastRun.reportPath);
  res.json({
    stats,
    recentScenarios: hist.recentScenarios(config, 6),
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
  }));
}));

app.post('/api/runs', wrap(async (req, res) => {
  try {
    res.status(202).json(await runner.start(selectionFrom(req.body || {})));
  } catch (err) {
    res.status(runner.isRunning() ? 409 : 400).json({ error: err.message });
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

// ------------------------------------------------------------ start

const { host, port } = config.server;
const server = app.listen(port, host, () => {
  console.log(`Test dashboard running at http://${host}:${port}`);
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
