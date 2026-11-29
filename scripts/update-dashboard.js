// Post-test parser: reports/latest-run.json -> dashboard/data/history.json + shared-state/STATUS.json
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const reportFile = path.join(root, 'reports', 'latest-run.json');
const historyFile = path.join(root, 'dashboard', 'data', 'history.json');
const statusFile = path.join(root, 'shared-state', 'STATUS.json');
const MAX_RUNS = 100;

const RULES = [
  ['ADB / Device Connection Error', /\badb\b|device offline|ECONNREFUSED.*4723|4723.*ECONNREFUSED/i],
  ['Cross-App State Sync Error', /session\.json|undefined\s*(id|otp)|otp.*undefined|id.*undefined/i],
  ['Assertion Failure', /expect\(|AssertionError/i],
  ['Locator / Element Not Found', /TimeoutError|waiting for (selector|locator)|NoSuchElement|locator\.\w+: Timeout/i],
  ['Network / API Error', /\b(500|404)\b|net::ERR_/i],
];
const classify = (msg) => (RULES.find(([, re]) => re.test(msg)) || ['Other Runtime Error'])[0];
const stripAnsi = (s) => String(s || '').replace(/\u001b\[[0-9;]*m/g, '');

function platformOf(project) {
  if (/android|adb|mobile/i.test(project)) return 'Android-USB';
  if (/e2e|sync/i.test(project)) return 'E2E-Sync';
  return 'Web';
}

function walk(suite, file, titles, out) {
  const f = suite.file || file;
  const t = suite.title && suite.title !== f ? [...titles, suite.title] : titles;
  (suite.specs || []).forEach((spec) => {
    (spec.tests || []).forEach((test) => {
      const results = test.results || [];
      const last = results[results.length - 1] || {};
      const status = test.status === 'skipped' ? 'skipped'
        : (test.status === 'expected' || test.status === 'flaky') ? 'passed' : 'failed';
      const err = last.error || (last.errors || [])[0] || {};
      const rec = {
        suite: f || t[0] || '', title: [...t, spec.title].join(' > '),
        status, durationMs: results.reduce((s, r) => s + (r.duration || 0), 0),
        projectName: test.projectName || 'default',
      };
      if (status === 'failed') {
        rec.errorMessage = stripAnsi(err.message || 'Unknown error');
        rec.errorCategory = classify(rec.errorMessage);
        rec.stack = stripAnsi(err.stack || '');
      }
      out.push(rec);
    });
  });
  (suite.suites || []).forEach((s) => walk(s, f, t, out));
}

function main() {
  if (!fs.existsSync(reportFile)) { console.error('Missing ' + reportFile); process.exit(1); }
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const cases = [];
  (report.suites || []).forEach((s) => walk(s, s.file, [], cases));

  const stamp = (report.stats && report.stats.startTime) || new Date().toISOString();
  const byProject = {};
  cases.forEach((c) => (byProject[c.projectName] = byProject[c.projectName] || []).push(c));

  const runs = Object.entries(byProject).map(([projectName, tests]) => ({
    runId: 'run-' + stamp.replace(/\D/g, '').slice(0, 14) + '-' + projectName.replace(/\W+/g, '-').toLowerCase(),
    timestamp: stamp, projectName, platform: platformOf(projectName),
    total: tests.length,
    passed: tests.filter((t) => t.status === 'passed').length,
    failed: tests.filter((t) => t.status === 'failed').length,
    skipped: tests.filter((t) => t.status === 'skipped').length,
    durationMs: tests.reduce((s, t) => s + t.durationMs, 0),
    tests: tests.map(({ projectName: _p, ...rest }) => rest),
  }));

  let history = [];
  if (fs.existsSync(historyFile)) { try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { history = []; } }
  const ids = new Set(runs.map((r) => r.runId));
  history = history.filter((r) => !ids.has(r.runId)).concat(runs).slice(-MAX_RUNS);
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));

  let status = {};
  if (fs.existsSync(statusFile)) { try { status = JSON.parse(fs.readFileSync(statusFile, 'utf8')); } catch { status = {}; } }
  status.lastRun = {
    updatedAt: new Date().toISOString(),
    runs: runs.map((r) => ({
      runId: r.runId, projectName: r.projectName, platform: r.platform,
      total: r.total, passed: r.passed, failed: r.failed, skipped: r.skipped,
      failures: r.tests.filter((t) => t.status === 'failed')
        .map((t) => ({ title: t.title, category: t.errorCategory, message: t.errorMessage.slice(0, 300) })),
    })),
  };
  fs.mkdirSync(path.dirname(statusFile), { recursive: true });
  fs.writeFileSync(statusFile, JSON.stringify(status, null, 2));
  console.log(`Dashboard updated: ${runs.length} run(s), ${history.length} in history.`);
}
main();
