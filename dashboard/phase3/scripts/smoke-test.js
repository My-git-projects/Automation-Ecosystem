#!/usr/bin/env node
'use strict';
/**
 * End-to-end check without the browser: creates a temp workspace copy of the config,
 * runs an offline sample suite, then checks history, report and empty workbook handling.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { loadConfig } = require('../src/config');
const { RunManager } = require('../src/runner');
const hist = require('../src/eta-and-history');
const creds = require('../src/credential-sync');
const { exportHistory } = require('../src/excel-reporter');

const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-smoke-'));
const cfgRaw = JSON.parse(fs.readFileSync(path.join(root, 'ecosystem.config.json'), 'utf8'));
cfgRaw.paths = {
  workspaceRoot: path.resolve(root, '..', '..'),
  historyDir: path.join(tmp, 'runs'),
  logsDir: path.join(tmp, 'logs'),
  reportsDir: path.join(tmp, 'reports'),
  credentialWorkbook: path.join(tmp, 'creds.xlsx'),
  pendingCredentials: path.join(tmp, 'pending.json'),
  credentialBackups: path.join(tmp, 'backups'),
  statusFile: path.join(tmp, 'STATUS.json'),
};
const cfgPath = path.join(tmp, 'ecosystem.config.json');
fs.writeFileSync(cfgPath, JSON.stringify(cfgRaw, null, 2));
process.env.ECOSYSTEM_CONFIG = cfgPath;

const waitFinished = (runner) => new Promise((resolve) => runner.once('finished', resolve));

(async () => {
  // Empty-history behaviour
  const cfg = loadConfig(cfgPath);
  const eta0 = hist.estimateEta([], { projectId: 'local-sandbox', suiteId: 'sample-workflow', tool: 'playwright' }, cfg);
  assert.ok(eta0.etaSec > 0 && eta0.basis === 'defaults', 'ETA falls back to defaults');

  require('child_process').execFileSync(process.execPath, [path.join(root, 'scripts', 'create-sample-credentials.js')], { env: process.env, stdio: 'inherit' });

  const runner = new RunManager(cfg);
  const logs = [];
  runner.on('log', (l) => logs.push(l.message));

  runner.start({ projectId: 'local-sandbox', suiteId: 'sample-workflow', tool: 'playwright' });
  const s1 = await waitFinished(runner);
  console.log('smoke run:', s1.status, s1.summary, `issues=${s1.issues.length}`);
  assert.strictEqual(s1.status, 'passed', 'offline sample suite passes');
  assert.strictEqual(s1.summary.total, 2, 'sample workflow records two cases');
  assert.ok(!logs.some((m) => /password|https?:\/\//i.test(m)), 'sample run does not log credentials or remote URLs');
  assert.ok(fs.existsSync(s1.reportPath), 'excel report written');
  const emptyCredential = await creds.describeCredential('local-sandbox', {
    workbookPath: cfg.paths.credentialWorkbook,
    pendingFile: cfg.paths.pendingCredentials,
    sheet: 'local-sandbox',
  });
  assert.strictEqual(emptyCredential.available, false, 'blank workbook credentials are handled safely');

  const h = hist.loadHistory(cfg.paths.historyDir);
  const eta1 = hist.estimateEta(h, { projectId: 'local-sandbox', suiteId: 'sample-workflow', tool: 'playwright', caseIds: ['sample-valid-form'] }, cfg);
  const pie = hist.statusBreakdown(h, { projectId: 'local-sandbox', suiteId: 'sample-workflow', tool: 'playwright' }, cfg);
  console.log('eta after history:', eta1.etaSec, eta1.basis, '| pie:', pie);
  assert.ok(['case-history', 'mixed'].includes(eta1.basis));
  assert.strictEqual(pie.total, 2);
  const csv = await exportHistory(h.map(hist.toHistoryRow), { format: 'csv', outDir: path.join(tmp, 'exports') });
  const xlsx = await exportHistory(h.map(hist.toHistoryRow), { format: 'xlsx', outDir: path.join(tmp, 'exports') });
  console.log('exports:', path.basename(csv), path.basename(xlsx));
  console.log('No shared STATUS.json file was changed.');
  console.log(`\nAll smoke checks passed. Temp files: ${tmp}`);
})().catch((err) => { console.error('SMOKE FAILED:', err); process.exit(1); });
