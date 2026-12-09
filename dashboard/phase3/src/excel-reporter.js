'use strict';
/**
 * Per-project Excel test report + Results-screen export (CSV / XLSX).
 *
 * Report sheets:
 *   Summary            one row per run + totals
 *   Test Cases         status/duration/error per case
 *   Test Inputs        input payload used per case (sensitive keys masked)
 *   Negative Messages  expected vs observed toasts / modals / pop-ups
 *   Error Handling     recovery actions and outcomes
 *   Issues             warnings/errors detected in the log
 *   Execution Log      log tail per run
 */
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { ensureDir, fileStamp, isFileLockedError } = require('./lib/fs-safe');

const SENSITIVE_KEY = /pass(word)?|pwd|secret|token|otp|pin|cvv|card.?number|api.?key/i;
const MAX_LOG_ROWS_PER_RUN = 3000;

const COLORS = {
  header: 'FF1B2A41',
  headerText: 'FFFFFFFF',
  passed: 'FFD9F2E3',
  failed: 'FFF9D9D5',
  skipped: 'FFF6EDC8',
  stopped: 'FFE3E7EC',
  error: 'FFF9D9D5',
  warning: 'FFFBE7C6',
};

// ---------------------------------------------------------------- helpers

function maskValue(key, value) {
  if (value === null || value === undefined) return '';
  if (SENSITIVE_KEY.test(key)) return '••••';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** Flatten nested input objects: { address: { city } } -> "address.city". */
function flattenInputs(obj, prefix = '') {
  const rows = [];
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) rows.push(...flattenInputs(v, key));
    else rows.push([key, maskValue(key, v)]);
  }
  return rows;
}

function asArray(runOrRuns) {
  if (!runOrRuns) return [];
  return Array.isArray(runOrRuns) ? runOrRuns : [runOrRuns];
}

const safeName = (s) => String(s || 'project').replace(/[^\w.-]+/g, '_').slice(0, 60);

/** Add a sheet with styled header, frozen first row, autofilter and widths. */
function addTableSheet(wb, name, columns, rows) {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ header: c.header, key: c.key, width: c.width || 16 }));
  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: COLORS.headerText } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLORS.header } };
  header.alignment = { vertical: 'middle' };
  for (const r of rows) ws.addRow(r);
  if (rows.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  if (!rows.length) ws.addRow({ [columns[0].key]: '(no data)' });
  return ws;
}

/** Colour cells in `key` column by status/severity value. */
function tintColumn(ws, key) {
  const col = ws.getColumn(key);
  col.eachCell({ includeEmpty: false }, (cell, rowNumber) => {
    if (rowNumber === 1) return;
    const argb = COLORS[String(cell.value || '').toLowerCase()];
    if (argb) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
  });
}

/** Write workbook; if the target is open in Excel (locked on Windows), save under a new name. */
async function writeWorkbookSafely(wb, filePath) {
  try {
    await wb.xlsx.writeFile(filePath);
    return filePath;
  } catch (err) {
    if (!isFileLockedError(err)) throw err;
    const alt = filePath.replace(/\.xlsx$/i, `_${Date.now()}.xlsx`);
    await wb.xlsx.writeFile(alt);
    return alt;
  }
}

// ---------------------------------------------------------------- report

/**
 * Build a per-project report from one or more runs.
 * @param {object|object[]} runOrRuns
 * @param {{ outDir: string, projectName?: string, fileName?: string }} opts
 * @returns {Promise<string>} path of the written .xlsx
 */
async function generateProjectReport(runOrRuns, opts = {}) {
  const runs = asArray(runOrRuns).filter((r) => r && r.runId);
  if (!runs.length) throw new Error('generateProjectReport: no runs given.');
  if (!opts.outDir) throw new Error('generateProjectReport: opts.outDir is required.');

  const projectId = runs[0].projectId;
  const projectName = opts.projectName || runs[0].projectName || projectId;
  const dir = ensureDir(path.join(opts.outDir, safeName(projectId)));
  const filePath = path.join(dir, opts.fileName || `${safeName(projectId)}_report_${fileStamp()}.xlsx`);

  const wb = new ExcelJS.Workbook();
  wb.creator = 'local-test-dashboard';
  wb.created = new Date();

  // --- Summary
  const summaryRows = runs.map((r) => {
    const s = r.summary || {};
    const executed = (s.passed || 0) + (s.failed || 0);
    const est = r.durations && r.durations.estimatedSec;
    const act = r.durations && r.durations.actualSec;
    return {
      runId: r.runId,
      environment: r.environment && r.environment.name ? r.environment.name : 'unmarked',
      projectId: r.projectId,
      suite: r.suiteName || r.suiteId,
      tool: r.tool,
      startedAt: r.startedAt ? new Date(r.startedAt) : '',
      status: r.status,
      total: s.total || 0,
      passed: s.passed || 0,
      failed: s.failed || 0,
      skipped: s.skipped || 0,
      passRate: executed ? (s.passed || 0) / executed : null,
      estimatedSec: Number.isFinite(est) ? est : null,
      actualSec: Number.isFinite(act) ? act : null,
      varianceSec: Number.isFinite(est) && Number.isFinite(act) ? Math.round(act - est) : null,
      issues: (r.issues || []).length,
    };
  });
  const sumWs = addTableSheet(wb, 'Summary', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Environment', key: 'environment', width: 13 },
    { header: 'Project ID', key: 'projectId', width: 22 },
    { header: 'Suite', key: 'suite', width: 24 },
    { header: 'Tool', key: 'tool', width: 12 },
    { header: 'Started', key: 'startedAt', width: 20 },
    { header: 'Status', key: 'status', width: 10 },
    { header: 'Total', key: 'total', width: 8 },
    { header: 'Passed', key: 'passed', width: 8 },
    { header: 'Failed', key: 'failed', width: 8 },
    { header: 'Skipped', key: 'skipped', width: 8 },
    { header: 'Pass rate', key: 'passRate', width: 10 },
    { header: 'Estimated (s)', key: 'estimatedSec', width: 13 },
    { header: 'Actual (s)', key: 'actualSec', width: 11 },
    { header: 'Variance (s)', key: 'varianceSec', width: 12 },
    { header: 'Issues', key: 'issues', width: 8 },
  ], summaryRows);
  sumWs.getColumn('startedAt').numFmt = 'yyyy-mm-dd hh:mm';
  sumWs.getColumn('passRate').numFmt = '0.0%';
  tintColumn(sumWs, 'status');
  // Totals row with live formulas so the sheet stays correct if rows are edited.
  if (summaryRows.length) {
    const last = summaryRows.length + 1;
    const t = sumWs.addRow({ runId: 'Total' });
    for (const key of ['total', 'passed', 'failed', 'skipped', 'issues']) {
      const letter = sumWs.getColumn(key).letter;
      t.getCell(key).value = { formula: `SUM(${letter}2:${letter}${last})` };
    }
    const p = sumWs.getColumn('passed').letter;
    const f = sumWs.getColumn('failed').letter;
    t.getCell('passRate').value = { formula: `IFERROR(SUM(${p}2:${p}${last})/(SUM(${p}2:${p}${last})+SUM(${f}2:${f}${last})),"")` };
    t.font = { bold: true };
  }
  // Header block above the table would break autofilter; put project info in sheet properties instead.
  sumWs.headerFooter.oddHeader = `&L${projectName}&RGenerated &D &T`;

  // --- Test Cases / Inputs / Negative / Error handling
  const caseRows = [];
  const inputRows = [];
  const negativeRows = [];
  const handlingRows = [];
  for (const r of runs) {
    for (const c of r.cases || []) {
      caseRows.push({
        runId: r.runId,
        caseId: c.caseId,
        name: c.name || c.caseId,
        tool: c.tool || r.tool,
        status: c.status,
        durationSec: Number.isFinite(c.durationMs) ? Math.round(c.durationMs / 100) / 10 : null,
        negative: c.negative ? 'yes' : '',
        error: c.error && c.error.message ? c.error.message : '',
      });
      for (const [field, value] of flattenInputs(c.inputs)) {
        inputRows.push({ runId: r.runId, caseId: c.caseId, field, value });
      }
      if (c.negative) {
        const observed = c.negative.observedMessages && c.negative.observedMessages.length ? c.negative.observedMessages : [{ kind: '', text: '(nothing captured)' }];
        for (const m of observed) {
          negativeRows.push({
            runId: r.runId,
            caseId: c.caseId,
            expected: c.negative.expectedError || '',
            kind: m.kind || '',
            observed: m.text || '',
            matched: c.negative.matched === undefined ? '' : c.negative.matched ? 'yes' : 'no',
            selector: m.selector || '',
            screenshot: m.screenshot || '',
          });
        }
      }
      for (const h of c.errorHandling || []) {
        handlingRows.push({ runId: r.runId, caseId: c.caseId, action: h.action || '', outcome: h.outcome || '', note: h.note || '' });
      }
    }
  }

  const casesWs = addTableSheet(wb, 'Test Cases', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Case ID', key: 'caseId', width: 22 },
    { header: 'Case', key: 'name', width: 40 },
    { header: 'Tool', key: 'tool', width: 12 },
    { header: 'Status', key: 'status', width: 10 },
    { header: 'Duration (s)', key: 'durationSec', width: 12 },
    { header: 'Negative test', key: 'negative', width: 12 },
    { header: 'Error', key: 'error', width: 60 },
  ], caseRows);
  tintColumn(casesWs, 'status');

  addTableSheet(wb, 'Test Inputs', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Case ID', key: 'caseId', width: 22 },
    { header: 'Field', key: 'field', width: 22 },
    { header: 'Value', key: 'value', width: 40 },
  ], inputRows);

  addTableSheet(wb, 'Negative Messages', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Case ID', key: 'caseId', width: 22 },
    { header: 'Expected message', key: 'expected', width: 34 },
    { header: 'Kind', key: 'kind', width: 12 },
    { header: 'Observed message', key: 'observed', width: 40 },
    { header: 'Matched', key: 'matched', width: 9 },
    { header: 'Selector', key: 'selector', width: 22 },
    { header: 'Screenshot', key: 'screenshot', width: 30 },
  ], negativeRows);

  addTableSheet(wb, 'Error Handling', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Case ID', key: 'caseId', width: 22 },
    { header: 'Action taken', key: 'action', width: 40 },
    { header: 'Outcome', key: 'outcome', width: 12 },
    { header: 'Note', key: 'note', width: 50 },
  ], handlingRows);

  // --- Evidence (failure screenshots)
  const evidenceItems = [];
  for (const r of runs) {
    for (const c of r.cases || []) {
      if (c.status !== 'failed') continue;
      const rawAtts = [...(Array.isArray(c.attachments) ? c.attachments : []), c.screenshot].filter(Boolean);
      const imgPath = rawAtts.map((a) => (a && typeof a === 'object' ? a.path : typeof a === 'string' ? a : ''))
        .find((p) => p && !/^https?:|^data:/i.test(p) && fs.existsSync(p));
      evidenceItems.push({
        runId: r.runId,
        caseId: c.caseId,
        name: c.name || c.caseId,
        tool: c.tool || r.tool,
        error: c.error && c.error.message ? c.error.message : '',
        imgPath: imgPath || '',
      });
    }
  }
  const evWs = addTableSheet(wb, 'Evidence', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Case ID', key: 'caseId', width: 22 },
    { header: 'Case', key: 'name', width: 38 },
    { header: 'Tool', key: 'tool', width: 12 },
    { header: 'Error', key: 'error', width: 50 },
    { header: 'Screenshot', key: 'screenshot', width: 48 },
  ], evidenceItems.map((it) => ({
    runId: it.runId,
    caseId: it.caseId,
    name: it.name,
    tool: it.tool,
    error: it.error,
    screenshot: it.imgPath ? '' : '(no screenshot)',
  })));
  evidenceItems.forEach((it, idx) => {
    if (!it.imgPath) return;
    const ext = /\.jpe?g$/i.test(it.imgPath) ? 'jpeg' : 'png';
    try {
      const imgId = wb.addImage({ filename: it.imgPath, extension: ext });
      const row = evWs.getRow(idx + 2);
      row.height = 140;
      evWs.addImage(imgId, { tl: { col: 5, row: idx + 1 }, ext: { width: 320, height: 180 } });
    } catch {
      evWs.getRow(idx + 2).getCell('screenshot').value = '(unreadable image)';
    }
  });

  // --- Issues
  const issueRows = [];
  for (const r of runs) for (const i of r.issues || []) {
    issueRows.push({ runId: r.runId, ts: i.ts ? new Date(i.ts) : '', severity: i.severity, label: i.label || '', message: i.message, source: i.source || '' });
  }
  const issuesWs = addTableSheet(wb, 'Issues', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Time', key: 'ts', width: 20 },
    { header: 'Severity', key: 'severity', width: 10 },
    { header: 'Type', key: 'label', width: 18 },
    { header: 'Message', key: 'message', width: 80 },
    { header: 'Source', key: 'source', width: 12 },
  ], issueRows);
  issuesWs.getColumn('ts').numFmt = 'hh:mm:ss';
  tintColumn(issuesWs, 'severity');

  // --- Execution Log
  const logRows = [];
  for (const r of runs) {
    const logs = (r.logs || []).slice(-MAX_LOG_ROWS_PER_RUN);
    for (const l of logs) logRows.push({ runId: r.runId, ts: l.ts ? new Date(l.ts) : '', level: l.level || 'info', source: l.source || '', message: l.message });
  }
  const logWs = addTableSheet(wb, 'Execution Log', [
    { header: 'Run ID', key: 'runId', width: 26 },
    { header: 'Time', key: 'ts', width: 12 },
    { header: 'Level', key: 'level', width: 9 },
    { header: 'Source', key: 'source', width: 12 },
    { header: 'Message', key: 'message', width: 120 },
  ], logRows);
  logWs.getColumn('ts').numFmt = 'hh:mm:ss';

  return writeWorkbookSafely(wb, filePath);
}

// ---------------------------------------------------------------- results export

const HISTORY_COLUMNS = [
  ['runId', 'Run ID'], ['environment', 'Environment'], ['projectId', 'Project ID'], ['projectName', 'Project'], ['suiteName', 'Suite'], ['tool', 'Tool'],
  ['status', 'Status'], ['startedAt', 'Started'], ['finishedAt', 'Finished'],
  ['total', 'Total'], ['passed', 'Passed'], ['failed', 'Failed'], ['skipped', 'Skipped'],
  ['estimatedSec', 'Estimated (s)'], ['actualSec', 'Actual (s)'], ['issueCount', 'Issues'],
];

function csvEscape(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Export history rows (see eta-and-history.toHistoryRow) as CSV or XLSX.
 * @returns {Promise<string>} written file path
 */
async function exportHistory(rows, { format = 'csv', outDir, fileName } = {}) {
  if (!outDir) throw new Error('exportHistory: outDir is required.');
  ensureDir(outDir);
  const base = fileName || `run-history_${fileStamp()}`;

  if (format === 'csv') {
    const file = path.join(outDir, `${base}.csv`);
    const lines = [HISTORY_COLUMNS.map(([, h]) => h).join(',')];
    for (const r of rows || []) lines.push(HISTORY_COLUMNS.map(([k]) => csvEscape(r[k])).join(','));
    fs.writeFileSync(file, '\uFEFF' + lines.join('\r\n'), 'utf8'); // BOM so Excel on Windows reads UTF-8
    return file;
  }

  const wb = new ExcelJS.Workbook();
  const ws = addTableSheet(wb, 'Run History',
    HISTORY_COLUMNS.map(([key, header]) => ({ key, header, width: key === 'runId' ? 26 : key.endsWith('Name') ? 24 : 12 })),
    (rows || []).map((r) => ({ ...r, startedAt: r.startedAt ? new Date(r.startedAt) : '', finishedAt: r.finishedAt ? new Date(r.finishedAt) : '' })));
  ws.getColumn('startedAt').numFmt = 'yyyy-mm-dd hh:mm';
  ws.getColumn('finishedAt').numFmt = 'yyyy-mm-dd hh:mm';
  tintColumn(ws, 'status');
  return writeWorkbookSafely(wb, path.join(outDir, `${base}.xlsx`));
}

module.exports = { generateProjectReport, exportHistory, maskValue, flattenInputs };
