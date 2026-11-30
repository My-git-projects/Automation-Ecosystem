#!/usr/bin/env node
'use strict';
/**
 * Simulated test suite for the "sandbox" project. Produces realistic output
 * (progress lines, warnings, a summary line) and structured results via
 * src/test-recorder.js, so every dashboard screen can be exercised offline.
 *
 * Case behaviour comes from ecosystem.config.json -> case.simulate.result:
 *   pass (default) | fail | skip | slow
 */
const path = require('path');
const { loadConfig, findSuite, selectedCases } = require('../src/config');
const recorder = require('../src/test-recorder');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const cfg = loadConfig(process.env.ECOSYSTEM_CONFIG || path.resolve(__dirname, '..', 'ecosystem.config.json'));
const suite = findSuite(cfg, args.project, args.suite);
if (!suite) {
  console.error(`Unknown suite ${args.project}/${args.suite}`);
  process.exit(2);
}
const tool = args.tool || process.env.TEST_TOOL || 'playwright';
const ids = (process.env.TEST_CASE_IDS || '').split(',').filter(Boolean);
const cases = selectedCases(suite, ids);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log(`Running ${cases.length} simulated case(s) with ${tool}; no network or app credentials are used.`);
  const counts = { passed: 0, failed: 0, skipped: 0 };

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const mode = (c.simulate && c.simulate.result) || 'pass';
    const started = Date.now();
    const base = tool === 'k6' ? 1500 : tool === 'appium' ? 1200 : 700;
    await sleep(base + Math.floor(Math.random() * 900) + (mode === 'slow' ? 1500 : 0));

    const rec = { caseId: c.id, name: c.name, tool, inputs: c.testData || {}, durationMs: Date.now() - started };
    if (c.negative) {
      rec.negative = {
        expectedError: c.expectedError,
        matched: true,
        observedMessages: [{ kind: c.errorKind || 'toast', text: c.expectedError, selector: '[role="alert"]' }],
      };
    }

    if (mode === 'fail') {
      rec.status = 'failed';
      rec.error = { message: 'Timeout 5000ms exceeded while waiting for locator "#order-confirmation"' };
      rec.errorHandling = [
        { action: 'Dismissed "Payment declined" modal and retried once', outcome: 'failed', note: 'Same modal after retry' },
        { action: 'Captured screenshot and page HTML', outcome: 'n/a' },
      ];
      rec.negative = { expectedError: '', matched: false, observedMessages: [{ kind: 'modal', text: 'Payment declined. Try another card.', selector: '.modal-body' }] };
      console.error(`Error: ${rec.error.message}`);
      console.log(`[${i + 1}/${cases.length}] x ${c.name} (${rec.durationMs}ms)`);
    } else if (mode === 'skip') {
      rec.status = 'skipped';
      console.log(`[${i + 1}/${cases.length}] - ${c.name} (skipped)`);
    } else {
      rec.status = 'passed';
      if (mode === 'slow') {
        console.log(`WARN search results took ${rec.durationMs}ms to render`);
        rec.errorHandling = [{ action: 'Waited for network idle before asserting', outcome: 'recovered' }];
      }
      console.log(`[${i + 1}/${cases.length}] ok ${c.name} (${rec.durationMs}ms)`);
    }
    counts[rec.status] += 1;
    recorder.recordCase(rec);

    if (c.rotatesCredential && rec.status === 'passed' && process.env.TEST_NEW_PASSWORD) {
      console.log('Password changed and re-login with the new password succeeded.');
      recorder.confirmCredentialRotation();
    }
  }

  console.log(`\n  ${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped`);
  process.exit(counts.failed ? 1 : 0);
})();
