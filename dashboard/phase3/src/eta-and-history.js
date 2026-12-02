'use strict';
/**
 * Run history storage + everything derived from it:
 *  - pre-run ETA (suite history -> per-case history -> config defaults)
 *  - Pass/Fail/Skipped breakdown for a selection (feeds the configurator pie)
 *  - Overview stats, recently added scenarios, history filtering
 *  - Live remaining-time blend (ETA vs observed progress)
 *
 * Every function tolerates an empty/missing history directory.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureDir, readJson, writeJsonAtomic } = require('./lib/fs-safe');
const { findSuite, expandTool, selectedCases, isFullSuite } = require('./config');

// ---------------------------------------------------------------- storage

function newRunId(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const t = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `run-${d}-${t}-${crypto.randomBytes(2).toString('hex')}`;
}

/** Fill defaults so older/hand-written run files don't break consumers. */
function normalizeRun(run) {
  const cases = Array.isArray(run.cases) ? run.cases : [];
  let summary = run.summary;
  if (!summary || typeof summary.total !== 'number') {
    summary = { total: cases.length, passed: 0, failed: 0, skipped: 0, source: 'structured' };
    for (const c of cases) if (summary[c.status] !== undefined) summary[c.status] += 1;
  }
  return {
    caseIds: [],
    issues: [],
    logs: [],
    steps: [],
    ...run,
    cases,
    summary,
    durations: { estimatedSec: null, actualSec: null, ...(run.durations || {}) },
  };
}

/** All runs, newest first. Corrupt files are skipped with a warning. */
function loadHistory(historyDir, { limit } = {}) {
  if (!historyDir || !fs.existsSync(historyDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(historyDir).filter((f) => f.endsWith('.json'));
  } catch (err) {
    console.warn(`[history] Cannot list ${historyDir}: ${err.message}`);
    return [];
  }
  const runs = [];
  for (const f of files) {
    const run = readJson(path.join(historyDir, f), null);
    if (run && typeof run === 'object' && run.runId) runs.push(normalizeRun(run));
  }
  runs.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
  return limit ? runs.slice(0, limit) : runs;
}

function saveRun(run, historyDir) {
  ensureDir(historyDir);
  return writeJsonAtomic(path.join(historyDir, `${run.runId}.json`), run);
}

function getRun(historyDir, runId) {
  if (!/^[\w-]+$/.test(String(runId))) return null; // no path traversal
  const run = readJson(path.join(historyDir, `${runId}.json`), null);
  return run ? normalizeRun(run) : null;
}

// ---------------------------------------------------------------- helpers

function median(nums) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function percentile(nums, p) {
  const a = nums.filter((n) => Number.isFinite(n)).sort((x, y) => x - y);
  if (!a.length) return null;
  return a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)];
}

const usable = (run) => run.status !== 'stopped' && run.status !== 'error' && run.status !== 'running';

/** Runs whose project/suite match and which executed the given (sub-)tool. */
function runsForTool(history, projectId, suiteId, tool) {
  return history.filter((r) =>
    r.projectId === projectId &&
    r.suiteId === suiteId &&
    usable(r) &&
    (r.tool === tool || (r.steps || []).some((s) => s.tool === tool)));
}

/** Duration in seconds attributable to `tool` within a run. */
function toolDurationSec(run, tool) {
  if (run.tool === tool && Number.isFinite(run.durations.actualSec)) return run.durations.actualSec;
  const step = (run.steps || []).find((s) => s.tool === tool);
  return step && Number.isFinite(step.durationSec) ? step.durationSec : null;
}

function confidenceFor(samples) {
  if (samples >= 5) return 'high';
  if (samples >= 2) return 'medium';
  return 'low';
}

// ---------------------------------------------------------------- ETA

function estimateForTool(history, sel, tool, suite, cases, defaults) {
  const window = defaults.historyWindow;
  const runs = runsForTool(history, sel.projectId, sel.suiteId, tool);
  const full = isFullSuite(suite, sel.caseIds);

  // 1) Whole suite selected: median of recent whole-suite runs.
  if (full) {
    const durs = runs.filter((r) => r.fullSuite !== false).slice(0, window)
      .map((r) => toolDurationSec(r, tool)).filter(Number.isFinite);
    if (durs.length) {
      return { tool, etaSec: Math.round(median(durs)), p90Sec: Math.round(percentile(durs, 90)), basis: 'suite-history', samples: durs.length };
    }
  }

  // 2) Per-case medians, plus a startup overhead.
  let fromHistory = 0;
  let total = 0;
  const caseShare = suite.defaultEtaSec && suite.cases && suite.cases.length
    ? suite.defaultEtaSec / suite.cases.length : null;
  for (const c of cases) {
    const durs = [];
    for (const r of runs) {
      for (const cr of r.cases) {
        if (cr.caseId === c.id && (!cr.tool || cr.tool === tool) && Number.isFinite(cr.durationMs)) durs.push(cr.durationMs / 1000);
      }
      if (durs.length >= window) break;
    }
    if (durs.length) { total += median(durs); fromHistory += 1; } else {
      total += c.estimatedSec || caseShare || defaults.perCaseEtaSec;
    }
  }

  // Overhead = run time not covered by case durations (browser launch, device boot...).
  const overheads = runs.slice(0, window).map((r) => {
    const sec = toolDurationSec(r, tool);
    const sum = r.cases.filter((cr) => !cr.tool || cr.tool === tool)
      .reduce((acc, cr) => acc + (Number.isFinite(cr.durationMs) ? cr.durationMs / 1000 : 0), 0);
    return Number.isFinite(sec) && sum > 0 ? Math.max(sec - sum, 0) : null;
  }).filter(Number.isFinite);
  const overhead = overheads.length ? median(overheads) : defaults.startupOverheadSec;

  const basis = fromHistory === cases.length && cases.length ? 'case-history' : fromHistory > 0 ? 'mixed' : 'defaults';
  return { tool, etaSec: Math.round(total + overhead), p90Sec: null, basis, samples: fromHistory };
}

/**
 * Pre-run ETA for a selection.
 * @returns {{ etaSec, basis, confidence, parts: Array, caseCount }}
 */
function estimateEta(history, sel, config) {
  const defaults = config.defaults || {};
  const suite = findSuite(config, sel.projectId, sel.suiteId);
  if (!suite) return { etaSec: null, basis: 'none', confidence: 'low', parts: [], caseCount: 0 };
  const cases = selectedCases(suite, sel.caseIds);

  // If the suite has a single combined command for "both", estimate it as one tool.
  const tools = suite.commands && suite.commands[sel.tool] ? [sel.tool] : expandTool(config, sel.tool);
  const parts = tools.map((t) => estimateForTool(history || [], sel, t, suite, cases, defaults));

  const parallel = tools.length > 1 && defaults.runBothInParallel;
  const etaSec = parallel ? Math.max(...parts.map((p) => p.etaSec)) : parts.reduce((a, p) => a + p.etaSec, 0);
  const minSamples = Math.min(...parts.map((p) => p.samples));
  const bases = [...new Set(parts.map((p) => p.basis))];
  return {
    etaSec,
    basis: bases.length === 1 ? bases[0] : 'mixed',
    confidence: parts.every((p) => p.basis === 'defaults') ? 'low' : confidenceFor(minSamples),
    parts,
    caseCount: cases.length,
    parallel,
  };
}

// ---------------------------------------------------------------- breakdown + stats

/**
 * Pass/Fail/Skipped counts for a selection.
 * mode "latest": latest status per case+tool (what the suite looks like now).
 * mode "all": every case execution in history.
 */
function statusBreakdown(history, sel, config, { mode = 'latest' } = {}) {
  const out = { passed: 0, failed: 0, skipped: 0, total: 0, runsConsidered: 0, mode };
  const tools = new Set(sel.tool ? [...expandTool(config, sel.tool), sel.tool] : []);
  const wantedCases = sel.caseIds && sel.caseIds.length ? new Set(sel.caseIds) : null;
  const seen = new Set();

  for (const run of history || []) {
    if (sel.projectId && run.projectId !== sel.projectId) continue;
    if (sel.suiteId && run.suiteId !== sel.suiteId) continue;
    if (run.status === 'running') continue;

    let counted = false;
    if (run.cases.length) {
      for (const c of run.cases) {
        const tool = c.tool || run.tool;
        if (tools.size && !tools.has(tool)) continue;
        if (wantedCases && !wantedCases.has(c.caseId)) continue;
        const key = `${c.caseId}::${tool}`;
        if (mode === 'latest' && seen.has(key)) continue;
        seen.add(key);
        if (out[c.status] !== undefined) { out[c.status] += 1; out.total += 1; counted = true; }
      }
    } else if (!wantedCases && (!tools.size || tools.has(run.tool)) && mode === 'all') {
      // No per-case data: fall back to the run summary.
      for (const k of ['passed', 'failed', 'skipped']) out[k] += run.summary[k] || 0;
      out.total += (run.summary.passed || 0) + (run.summary.failed || 0) + (run.summary.skipped || 0);
      counted = true;
    }
    if (counted) out.runsConsidered += 1;
  }
  return out;
}

function overviewStats(history, { days = 7 } = {}) {
  const since = Date.now() - days * 86400000;
  const recent = (history || []).filter((r) => Date.parse(r.startedAt) >= since && r.status !== 'running');
  const caseTotals = { passed: 0, failed: 0, skipped: 0 };
  for (const r of recent) for (const k of Object.keys(caseTotals)) caseTotals[k] += r.summary[k] || 0;
  const executed = caseTotals.passed + caseTotals.failed;
  const durs = recent.map((r) => r.durations.actualSec).filter(Number.isFinite);
  const last = (history || []).find((r) => r.status !== 'running') || null;
  return {
    windowDays: days,
    runs: recent.length,
    totalRunsAllTime: (history || []).length,
    caseTotals,
    passRate: executed ? Math.round((caseTotals.passed / executed) * 1000) / 10 : null,
    avgDurationSec: durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : null,
    failedRuns: recent.filter((r) => r.status === 'failed').length,
    lastRun: last ? toHistoryRow(last) : null,
  };
}

/** Cases with an addedAt date, newest first. */
function recentScenarios(config, limit = 6) {
  const out = [];
  for (const p of config.projects || []) {
    for (const s of p.suites || []) {
      for (const c of s.cases || []) {
        if (c.addedAt) out.push({ projectId: p.id, projectName: p.name, suiteId: s.id, suiteName: s.name, caseId: c.id, name: c.name, addedAt: c.addedAt, negative: !!c.negative, tags: c.tags || [] });
      }
    }
  }
  return out.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt))).slice(0, limit);
}

/** Lightweight row for tables (no logs/cases). */
function toHistoryRow(r) {
  return {
    runId: r.runId,
    projectId: r.projectId,
    projectName: r.projectName || r.projectId,
    suiteId: r.suiteId,
    suiteName: r.suiteName || r.suiteId,
    tool: r.tool,
    environment: r.environment && r.environment.name ? r.environment.name : 'unmarked',
    status: r.status,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt || null,
    total: r.summary.total,
    passed: r.summary.passed,
    failed: r.summary.failed,
    skipped: r.summary.skipped,
    estimatedSec: r.durations.estimatedSec,
    actualSec: r.durations.actualSec,
    issueCount: (r.issues || []).length,
    reportPath: r.reportPath || null,
  };
}

/** Filters: projectId, suiteId, tool, status, from, to (ISO dates), q (free text). */
function filterHistory(history, f = {}) {
  const q = f.q ? String(f.q).toLowerCase() : null;
  const from = f.from ? Date.parse(f.from) : null;
  const to = f.to ? Date.parse(f.to) + 86399999 : null; // inclusive end-of-day
  return (history || []).filter((r) => {
    if (f.projectId && r.projectId !== f.projectId) return false;
    if (f.suiteId && r.suiteId !== f.suiteId) return false;
    if (f.tool && r.tool !== f.tool) return false;
    if (f.status && r.status !== f.status) return false;
    const t = Date.parse(r.startedAt);
    if (from && t < from) return false;
    if (to && t > to) return false;
    if (q) {
      const hay = [r.runId, r.projectName, r.suiteName, r.projectId, r.suiteId, ...r.cases.map((c) => c.name || c.caseId)].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// ---------------------------------------------------------------- live countdown

/**
 * Remaining seconds, blending the pre-run ETA with observed progress.
 * Early on we trust the ETA; as progress grows we trust the observed rate more.
 * Returns null when nothing is known.
 */
function remainingTime({ etaSec, elapsedSec, progress }) {
  const byEta = Number.isFinite(etaSec) && etaSec > 0 ? Math.max(etaSec - elapsedSec, 0) : null;
  const byProgress = progress > 0.05 && progress < 1 ? elapsedSec / progress - elapsedSec : null;
  if (byEta === null && byProgress === null) return null;
  if (byEta === null) return Math.round(byProgress);
  if (byProgress === null) return Math.round(byEta);
  const w = Math.min(progress, 0.8);
  return Math.round(byEta * (1 - w) + byProgress * w);
}

module.exports = {
  newRunId,
  normalizeRun,
  loadHistory,
  saveRun,
  getRun,
  estimateEta,
  statusBreakdown,
  overviewStats,
  recentScenarios,
  toHistoryRow,
  filterHistory,
  remainingTime,
  _internals: { median, percentile },
};
