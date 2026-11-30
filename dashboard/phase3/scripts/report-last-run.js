#!/usr/bin/env node
'use strict';
/**
 * Regenerate an Excel report from saved history.
 *   node scripts/report-last-run.js                 -> latest run
 *   node scripts/report-last-run.js --project sandbox --last 10   -> last 10 runs of a project in one workbook
 */
const path = require('path');
const { loadConfig } = require('../src/config');
const { loadHistory } = require('../src/eta-and-history');
const { generateProjectReport } = require('../src/excel-reporter');

const argv = process.argv.slice(2);
const arg = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };

const cfg = loadConfig(process.env.ECOSYSTEM_CONFIG || path.resolve(__dirname, '..', 'ecosystem.config.json'));
let runs = loadHistory(cfg.paths.historyDir).filter((r) => r.status !== 'running');
const project = arg('project') || (runs[0] && runs[0].projectId);
runs = runs.filter((r) => r.projectId === project).slice(0, Number(arg('last')) || 1);

if (!runs.length) {
  console.log('No runs found in history yet. Start a run from the dashboard first.');
  process.exit(0);
}
generateProjectReport(runs, { outDir: cfg.paths.reportsDir })
  .then((file) => console.log(`Report written: ${file}`))
  .catch((err) => { console.error(err.message); process.exit(1); });
