'use strict';
/**
 * Import this from Playwright / WebdriverIO / Node test code to send structured
 * results (inputs, negative pop-ups, recovery actions) back to the dashboard.
 *
 * The runner sets RUN_RESULT_FILE for each step; every call appends one JSON line.
 * Outside the dashboard (RUN_RESULT_FILE unset) all calls are harmless no-ops.
 *
 *   const rec = require('<path>/src/test-recorder');
 *   rec.recordCase({
 *     caseId: 'login-wrong-password', name: 'Login with wrong password', status: 'passed',
 *     durationMs: 1830,
 *     inputs: { username: 'test-user', password: 'test-only' },          // password gets masked
 *     negative: { expectedError: 'Incorrect username or password', matched: true,
 *                 observedMessages: [{ kind: 'toast', text: 'Incorrect username or password' }] },
 *     errorHandling: [{ action: 'Dismissed toast and retried', outcome: 'recovered' }],
 *   });
 */
const fs = require('fs');

const SENSITIVE_KEY = /pass(word)?|pwd|secret|token|otp|pin|cvv|card.?number|api.?key|email|e-mail|phone|mobile|contact/i;

function maskInputs(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = SENSITIVE_KEY.test(k) ? '••••' : v && typeof v === 'object' ? maskInputs(v) : v;
  }
  return out;
}

function write(record) {
  const file = process.env.RUN_RESULT_FILE;
  if (!file) return false;
  try {
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), tool: process.env.TEST_TOOL, ...record }) + '\n', 'utf8');
    return true;
  } catch (err) {
    console.warn(`[test-recorder] could not write result: ${err.message}`);
    return false;
  }
}

/** One finished test case. status: passed | failed | skipped. */
function recordCase(rec) {
  if (!rec || !rec.caseId) throw new Error('recordCase: caseId is required');
  return write({ type: 'case', ...rec, inputs: maskInputs(rec.inputs || {}) });
}

/**
 * Call ONLY after the app accepted TEST_NEW_PASSWORD and a re-login with it worked.
 * The runner then writes the candidate it generated into the credential workbook.
 */
function confirmCredentialRotation(role = process.env.TEST_CREDENTIAL_ROLE || 'default') {
  return write({ type: 'rotation-confirmed', role });
}

/** Surface a warning/error in the Live monitor's issues panel. */
function reportIssue(message, severity = 'warning', label = 'Reported by test') {
  return write({ type: 'issue', message, severity, label });
}

/** Optional explicit progress, parsed by the runner from stdout. */
function progress(done, total) {
  console.log(`[${done}/${total}]`);
}

module.exports = { recordCase, confirmCredentialRotation, reportIssue, progress, maskInputs };
