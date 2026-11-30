'use strict';

const { recordCase } = require('./test-recorder');

const SENSITIVE = /pass(word)?|pwd|secret|token|otp|pin|cvv|card.?number|api.?key/i;
const slug = (value) => String(value || 'case').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90) || 'case';

function metadataFor(test) {
  for (const item of test.annotations || []) {
    if (item.type !== 'dashboard' || !item.description) continue;
    try {
      const data = JSON.parse(item.description);
      return data && typeof data === 'object' ? data : {};
    } catch {
      return {};
    }
  }
  return {};
}

function sanitizeInputs(inputs) {
  if (!inputs || typeof inputs !== 'object') return {};
  return Object.fromEntries(Object.entries(inputs).map(([key, value]) => [
    key,
    SENSITIVE.test(key) ? '••••' : value && typeof value === 'object' ? sanitizeInputs(value) : value,
  ]));
}

class DashboardReporter {
  onTestEnd(test, result) {
    const data = metadataFor(test);
    const status = ['passed', 'failed', 'skipped'].includes(result.status) ? result.status : 'failed';
    const errors = (result.errors || []).map((error) => ({
      message: error.message || String(error),
      stack: error.stack || '',
    }));
    const titlePath = typeof test.titlePath === 'function' ? test.titlePath() : test.titlePath;
    const testPath = Array.isArray(titlePath) ? titlePath.join(' ') : '';
    const name = test.title || testPath || 'Unnamed test';

    recordCase({
      caseId: data.caseId || slug(testPath),
      name,
      status,
      durationMs: Number(result.duration) || 0,
      inputs: sanitizeInputs(data.inputs),
      negative: data.negative || null,
      errorHandling: Array.isArray(data.errorHandling) ? data.errorHandling : [],
      error: errors[0] || null,
      attachments: [],
      tool: 'playwright',
    });
  }
}

module.exports = DashboardReporter;
