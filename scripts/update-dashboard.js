// Normalize Playwright JSON into dashboard history and a safe STATUS.json summary.
// This adapter is the small middle layer between test runners and the read-only dashboard.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const reportFile = path.join(root, 'reports', 'latest-run.json');
const historyFile = path.join(root, 'dashboard', 'data', 'history.json');
const catalogFile = path.join(root, 'dashboard', 'data', 'catalog.json');
const statusFile = path.join(root, 'shared-state', 'STATUS.json');
const MAX_RUNS = 100;

const RULES = [
  ['ADB / Device Connection Error', /\badb\b|device offline|ECONNREFUSED.*4723|4723.*ECONNREFUSED/i],
  ['Cross-App State Sync Error', /session\.json|undefined\s*(id|otp)|otp.*undefined|id.*undefined/i],
  ['Assertion Failure', /expect\(|AssertionError/i],
  ['Locator / Element Not Found', /TimeoutError|waiting for (selector|locator)|NoSuchElement|locator\.\w+: Timeout/i],
  ['Network / API Error', /\b(500|404)\b|net::ERR_|ECONNRESET|ENOTFOUND/i],
];
const classify = (message) => (RULES.find(([, pattern]) => pattern.test(message)) || ['Other Runtime Error'])[0];
const stripAnsi = (value) => String(value || '').replace(/\u001b\[[0-9;]*m/g, '');
const safeMessage = (value) => stripAnsi(value)
  .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [masked]')
  .replace(/((?:password|passwd|token|secret|authorization)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[masked]')
  .replace(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/g, '[masked token]')
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[masked email]');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function platformOf(runner) {
  if (/android|adb|mobile/i.test(runner)) return 'Android-USB';
  if (/e2e|sync/i.test(runner)) return 'E2E-Sync';
  return 'Web';
}

function projectFor(file, catalog) {
  const normalized = String(file || '').replace(/\\/g, '/').toLowerCase();
  const baseName = path.posix.basename(normalized);
  const project = (catalog.projects || []).find((entry) => (entry.filePatterns || []).some((pattern) => {
    const value = String(pattern).toLowerCase();
    return value.includes('/') ? normalized.endsWith(value) : baseName === value;
  }));
  if (project) return project;
  // Generic framework suites (not owned by an application project) belong to
  // the automation-ecosystem project — this is what desktop/assistant triage
  // reads for project scope "automation-ecosystem".
  const generic = !normalized.includes('/projects/') &&
    /(^|\/)(web-functional|android-functional|e2e-cross-platform|non-functional)\//.test(normalized);
  const ecosystem = (catalog.projects || []).find((entry) => entry.id === 'automation-ecosystem');
  if (generic && ecosystem) return ecosystem;
  return { id: 'unmapped-tests', name: 'Unmapped tests', suites: {} };
}

function annotationMetadata(test) {
  const annotation = (test.annotations || []).find((item) => item.type === 'dashboard' && item.description);
  if (!annotation) return {};
  try { return JSON.parse(annotation.description); } catch { return {}; }
}

function metadataFor(project, file, test) {
  const baseName = path.posix.basename(String(file || '').replace(/\\/g, '/'));
  const configured = (project.suites && project.suites[baseName]) || {};
  const annotation = annotationMetadata(test);
  const functionalPath = /non-functional|performance|lighthouse|a11y|accessibility|vitals|load/i.test(file);
  return {
    module: annotation.module || configured.module || baseName.replace(/\.(spec|test)\.[^.]+$/i, '').replace(/[-_]/g, ' ') || 'Unassigned',
    testType: String(annotation.type || configured.type || (functionalPath ? 'non-functional' : 'functional')).toLowerCase(),
    method: annotation.method || configured.method || 'Playwright UI / API assertions',
    dataUsed: annotation.dataUsed || configured.dataUsed || 'Not recorded in the test report',
  };
}

function attemptFor(result, index) {
  const retry = Number.isFinite(result.retry) ? result.retry : index;
  const rawStatus = String(result.status || '').toLowerCase();
  const status = rawStatus === 'passed' ? 'passed' : rawStatus === 'skipped' ? 'review' : 'failed';
  const error = result.error || (result.errors || [])[0] || {};
  const errorMessage = safeMessage(error.message || '');
  return {
    number: retry + 1,
    label: retry === 0 ? 'Initial' : 'Retest ' + retry,
    status,
    durationMs: Number(result.duration || 0),
    errorCategory: status === 'failed' ? classify(errorMessage) : '',
    errorMessage,
  };
}

function finalStatus(test, attempts) {
  const value = String(test.status || '').toLowerCase();
  if (value === 'expected' || value === 'flaky' || value === 'passed') return 'passed';
  if (value === 'skipped') return 'review';
  return attempts.length ? attempts[attempts.length - 1].status : 'review';
}

function walk(suite, inheritedFile, titles, out) {
  const file = suite.file || inheritedFile;
  const nextTitles = suite.title && suite.title !== file ? [...titles, suite.title] : titles;
  (suite.specs || []).forEach((spec) => {
    (spec.tests || []).forEach((test) => {
      const results = test.results || [];
      const attempts = results.map(attemptFor);
      const status = finalStatus(test, attempts);
      const last = results[results.length - 1] || {};
      const error = last.error || (last.errors || [])[0] || {};
      const message = safeMessage(error.message || '');
      const category = status === 'failed' ? classify(message) : '';
      const project = projectFor(file, walk.catalog);
      const metadata = metadataFor(project, file, test);
      const raisedConcerns = [];
      if (status === 'failed') raisedConcerns.push({ title: category, detail: message || 'Test failed without an error message.', kind: 'failed' });
      else if (status === 'review') raisedConcerns.push({ title: 'Outcome needs review', detail: 'Skipped or inconclusive; this case was not verified.', kind: 'review' });
      else if (attempts.some((attempt) => attempt.status === 'failed')) raisedConcerns.push({ title: 'Passed after retest', detail: 'An earlier attempt failed; review the test and environment for flakiness.', kind: 'review' });
      out.push({
        suite: file || nextTitles[0] || '',
        title: [...nextTitles, spec.title].join(' > '),
        runner: test.projectName || 'default',
        status,
        durationMs: attempts.reduce((sum, attempt) => sum + attempt.durationMs, 0),
        attempts: attempts.length ? attempts : [{ number: 1, label: 'Initial', status: 'review', durationMs: 0, errorCategory: '', errorMessage: '' }],
        ...metadata,
        raisedConcerns,
        ...(category ? { errorCategory: category, errorMessage: message, stack: safeMessage(error.stack || '') } : {}),
        ...(status === 'review' ? { reviewReason: 'Skipped or inconclusive; outcome needs review.' } : {}),
      });
    });
  });
  (suite.suites || []).forEach((child) => walk(child, file, nextTitles, out));
}

function main() {
  if (!fs.existsSync(reportFile)) { console.error('Missing ' + reportFile); process.exit(1); }
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const catalog = readJson(catalogFile, { projects: [] });
  const cases = [];
  walk.catalog = catalog;
  (report.suites || []).forEach((suite) => walk(suite, suite.file, [], cases));
  const stamp = (report.stats && report.stats.startTime) || new Date().toISOString();
  const grouped = new Map();
  cases.forEach((testCase) => {
    const project = projectFor(testCase.suite, catalog);
    // The runner project (Chromium, Firefox, Android, and so on) remains visible as its own run dimension.
    const rawTest = testCase.runner || 'default';
    const key = project.id + '\u0000' + rawTest;
    if (!grouped.has(key)) grouped.set(key, { project, runner: rawTest, tests: [] });
    grouped.get(key).tests.push(testCase);
  });

  let history = readJson(historyFile, []);
  const runs = [...grouped.values()].map(({ project, runner, tests }) => {
    const runId = 'run-' + stamp.replace(/\D/g, '').slice(0, 14) + '-' + project.id + '-' + runner.replace(/\W+/g, '-').toLowerCase();
    const previous = history.find((run) => run.runId === runId);
    const iteration = previous ? previous.iteration : history.filter((run) => !run.sample && run.projectId === project.id && run.runner === runner).length + 1;
    return {
      runId,
      timestamp: stamp,
      projectId: project.id,
      projectName: project.name,
      runner,
      platform: platformOf(runner),
      iteration,
      iterationLabel: 'Run ' + iteration,
      sample: false,
      total: tests.length,
      passed: tests.filter((test) => test.status === 'passed').length,
      failed: tests.filter((test) => test.status === 'failed').length,
      skipped: tests.filter((test) => test.status === 'review').length,
      durationMs: tests.reduce((sum, test) => sum + test.durationMs, 0),
      tests,
    };
  });

  const replacedIds = new Set(runs.map((run) => run.runId));
  history = history.filter((run) => !replacedIds.has(run.runId)).concat(runs).slice(-MAX_RUNS);
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  fs.writeFileSync(historyFile, JSON.stringify(history, null, 2));

  // Phase 6.10: also emit schema-valid phase3 run records
  // (dashboard/phase3/data/runs/, see dashboard/phase3/run-schema.json) so the
  // phase3 dashboard and the AI assistant triage read the same fresh runs
  // instead of stale Dec-2026 files. RunId suffix is a deterministic hash of
  // the history runId, so re-ingesting the same report overwrites one file.
  const crypto = require('crypto');
  const phase3Dir = path.join(root, 'dashboard', 'phase3', 'data', 'runs');
  fs.mkdirSync(phase3Dir, { recursive: true });
  const stampDigits = stamp.replace(/\D/g, '').slice(0, 14);
  for (const run of runs) {
    const suffix = crypto.createHash('sha256').update(run.runId).digest('hex').slice(0, 4);
    const phase3RunId = 'run-' + stampDigits.slice(0, 8) + '-' + stampDigits.slice(8, 14) + '-' + suffix;
    const actualSec = Math.round((run.durationMs || 0) / 100) / 10;
    const record = {
      schemaVersion: 1,
      runId: phase3RunId,
      projectId: run.projectId,
      projectName: run.projectName,
      suiteId: run.projectId + '-' + run.runner.replace(/\W+/g, '-').toLowerCase(),
      suiteName: run.projectName + ' (' + run.runner + ')',
      tool: 'playwright',
      caseIds: [],
      fullSuite: true,
      status: run.failed ? 'failed' : 'passed',
      startedAt: stamp,
      finishedAt: new Date(Date.parse(stamp) + (run.durationMs || 0)).toISOString(),
      durations: { estimatedSec: actualSec, actualSec, varianceSec: 0, etaBasis: 'defaults' },
      summary: { total: run.total, passed: run.passed, failed: run.failed, skipped: run.skipped, source: 'structured' },
      steps: [{ tool: 'playwright', command: 'ingest: scripts/update-dashboard.js <- reports/latest-run.json', exitCode: run.failed ? 1 : 0, durationSec: actualSec }],
      cases: run.tests.map((t) => ({
        caseId: (run.runner + '-' + t.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90),
        // Spec title only (last segment): matches the name triage derives
        // from reports/latest-run.json, so cross-source fingerprint dedupe holds.
        name: t.title.split(' > ').pop(),
        tool: 'playwright',
        status: t.status === 'passed' ? 'passed' : t.status === 'failed' ? 'failed' : 'skipped',
        durationMs: t.durationMs || 0,
        inputs: {},
        error: t.status === 'failed' ? { message: t.errorMessage || '', stack: t.stack || '' } : null,
        attachments: [],
      })),
      issues: [],
      logs: [],
      credential: null,
      environment: { name: 'dev', dataScope: 'dev-test', machine: require('os').hostname(), platform: process.platform },
      reportPath: 'reports/latest-run.json',
    };
    fs.writeFileSync(path.join(phase3Dir, phase3RunId + '.json'), JSON.stringify(record, null, 2));
  }

  const status = readJson(statusFile, {});
  status.lastRun = {
    updatedAt: new Date().toISOString(),
    runs: runs.map((run) => ({
      runId: run.runId, projectId: run.projectId, projectName: run.projectName, runner: run.runner, platform: run.platform,
      total: run.total, passed: run.passed, failed: run.failed, skipped: run.skipped,
      failures: run.tests.filter((test) => test.status === 'failed').map((test) => ({
        title: test.title, category: test.errorCategory, message: String(test.errorMessage || '').slice(0, 300),
      })),
    })),
  };
  fs.mkdirSync(path.dirname(statusFile), { recursive: true });
  fs.writeFileSync(statusFile, JSON.stringify(status, null, 2));
  console.log('Dashboard updated: ' + runs.length + ' run(s), ' + history.length + ' in history.');
}

main();
