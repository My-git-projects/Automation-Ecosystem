'use strict';

const { recordCase } = require('./test-recorder');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SENSITIVE = /pass(word)?|pwd|secret|token|otp|pin|cvv|card.?number|api.?key|email|e-mail|phone|mobile|contact/i;
// Case IDs written by the specs: AUTH-01, ORD-07-SUB, UI-04B, CLEANUP-DEF-01-2, SHIFT-NEG-01 ...
const CASE_ID_PREFIX = /^([A-Z]+(?:-[A-Z0-9]+)+)\b/;
const NEGATIVE_ID = /^(?:NEG-|AUTH-(?!01$)\d+$|DEF-|SHIFT-NEG)/;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const clean = (text) => String(text || '').replace(ANSI, '');

/** Readable slug plus a short hash of the full title path, so two long titles never collapse into one ID. */
const slug = (value) => {
  const text = String(value || 'case');
  const base = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'case';
  return `${base}-${crypto.createHash('sha1').update(text).digest('hex').slice(0, 6)}`;
};

function metadataFor(test, result) {
  const found = [];
  const seen = new Set();
  const add = (data) => {
    if (!data || typeof data !== 'object') return;
    const key = JSON.stringify(data);
    if (!seen.has(key)) { seen.add(key); found.push(data); }
  };
  for (const item of test.annotations || []) {
    if (item.type !== 'dashboard' || !item.description) continue;
    try {
      add(JSON.parse(item.description));
    } catch {
      // Continue and try other annotations/attachments.
    }
  }
  for (const attachment of (result && result.attachments) || []) {
    if (!String(attachment.name || '').startsWith('dashboard-metadata-')) continue;
    try {
      const body = attachment.body || (attachment.path && fs.readFileSync(attachment.path));
      if (body) add(JSON.parse(Buffer.from(body).toString('utf8')));
    } catch {
      // An unreadable optional metadata attachment must not hide the test result.
    }
  }
  return found;
}

/** Case ID declared on the test itself, e.g. test('...', { annotation: { type: 'case-id', description: 'SHIFT-01' } }). */
function declaredCaseId(test, result) {
  const all = [...(test.annotations || []), ...((result && result.annotations) || [])];
  const hit = all.find((a) => a && a.type === 'case-id' && a.description);
  return hit ? String(hit.description).trim() : null;
}

/** All test.step() entries (nested included), keyed by the case ID their title starts with. */
function stepsByCaseId(result) {
  const map = new Map();
  const walk = (steps) => {
    for (const s of steps || []) {
      if (s.category === 'test.step') {
        const m = CASE_ID_PREFIX.exec(String(s.title || ''));
        if (m && !map.has(m[1])) map.set(m[1], s);
      }
      walk(s.steps);
    }
  };
  walk(result && result.steps);
  return map;
}

function sanitizeInputs(inputs) {
  if (!inputs || typeof inputs !== 'object') return {};
  return Object.fromEntries(Object.entries(inputs).map(([key, value]) => [
    key,
    SENSITIVE.test(key) ? '••••' : value && typeof value === 'object' ? sanitizeInputs(value) : value,
  ]));
}

const firstError = (errors) => (errors && errors[0] ? { message: clean(errors[0].message || String(errors[0])), stack: clean(errors[0].stack) } : null);
const safeSegment = (s, fallback) => String(s || fallback).replace(/[^\w.-]+/g, '_').slice(0, 80) || fallback;

function persistFailureScreenshots(result, caseId) {
  const images = ((result && result.attachments) || []).filter((att) =>
    att && att.contentType && att.contentType.startsWith('image/') && (att.path || att.body));
  if (!images.length) return [];
  const reportsDir = process.env.RUN_REPORTS_DIR || path.resolve(__dirname, '../data/reports');
  const projectSeg = safeSegment(process.env.TEST_PROJECT_ID, 'default');
  const runSeg = safeSegment(process.env.RUN_ID, 'adhoc');
  const caseSeg = safeSegment(caseId, 'case');
  const evidenceDir = path.join(reportsDir, projectSeg, 'evidence', runSeg);
  try {
    fs.mkdirSync(evidenceDir, { recursive: true });
  } catch {
    return [];
  }
  const saved = [];
  images.forEach((att, idx) => {
    const ext = att.contentType.includes('jpeg') || att.contentType.includes('jpg') ? 'jpg' : 'png';
    const fileName = images.length === 1 ? `${caseSeg}.${ext}` : `${caseSeg}-${idx + 1}.${ext}`;
    const destPath = path.join(evidenceDir, fileName);
    try {
      if (att.path && fs.existsSync(att.path)) fs.copyFileSync(att.path, destPath);
      else if (att.body) fs.writeFileSync(destPath, att.body);
      else return;
      saved.push({
        name: att.name || 'screenshot',
        contentType: att.contentType,
        path: destPath,
        url: `/reports/${encodeURIComponent(projectSeg)}/evidence/${encodeURIComponent(runSeg)}/${encodeURIComponent(fileName)}`,
      });
    } catch {
      // Do not fail test recording if copying an evidence image fails.
    }
  });
  return saved;
}

class DashboardReporter {
  onTestEnd(test, result) {
    const metadata = metadataFor(test, result);
    const testStatus = ['passed', 'failed', 'skipped'].includes(result.status) ? result.status : 'failed';
    const errors = (result.errors || []).map((error) => ({ message: clean(error.message || String(error)), stack: clean(error.stack) }));
    const titlePath = typeof test.titlePath === 'function' ? test.titlePath() : test.titlePath;
    const testPath = Array.isArray(titlePath) ? titlePath.join(' ') : '';
    const name = test.title || testPath || 'Unnamed test';
    const steps = stepsByCaseId(result);
    const fallbackId = declaredCaseId(test, result) || slug(testPath);

    const records = [...metadata];
    // Every case-ID step gets a row, including steps that passed without recording metadata (e.g. UI-00, UI-01)
    // and a step that failed before it could record anything.
    for (const [id, step] of steps) {
      if (!records.some((r) => r.caseId === id)) records.push(step.error ? { caseId: id, error: clean(step.error.message) } : { caseId: id });
    }
    if (!records.length) records.push({}); // plain test without steps or metadata: one row for the test
    const single = records.length === 1;

    for (const data of records) {
      const caseId = data.caseId || fallbackId;
      const step = steps.get(caseId);
      const isCleanup = /^CLEANUP-/.test(caseId);

      // Per-row status/duration: own test.step when there is one; cleanup rows pass unless they report an error;
      // otherwise the whole test's result.
      let status = testStatus;
      let durationMs = single ? Number(result.duration) || 0 : null;
      let error = data.error ? { message: data.error } : null;
      if (step) {
        status = step.error ? 'failed' : testStatus === 'skipped' ? 'skipped' : 'passed';
        durationMs = Number(step.duration) || 0;
        if (step.error && !error) error = firstError([step.error]);
      } else if (isCleanup) {
        status = data.error ? 'failed' : 'passed';
      } else if (!error && status === 'failed') {
        error = errors[0] || null;
      }

      const expected = data.expected || data.expectedError;
      const observed = data.observed || data.observedMessage;
      const negative = data.negative || (NEGATIVE_ID.test(String(caseId)) && expected ? {
        expectedError: expected,
        observedMessages: observed ? [{ kind: 'test assertion', text: observed, matched: status === 'passed' }] : [],
      } : null);

      const caseAttachments = status === 'failed' ? persistFailureScreenshots(result, caseId) : [];

      recordCase({
        caseId,
        name: data.caseId ? `${name} · ${data.caseId}` : name,
        status,
        durationMs,
        inputs: sanitizeInputs(data.inputs || data.inputFields),
        negative,
        errorHandling: Array.isArray(data.errorHandling) ? data.errorHandling
          : data.recovery ? [{ action: data.recovery, outcome: 'recorded' }] : [],
        error,
        attachments: caseAttachments,
        tool: 'playwright',
      });
    }
  }
}

module.exports = DashboardReporter;
