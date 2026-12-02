'use strict';
/**
 * Loads ecosystem.config.json, resolves paths, compiles regexes and turns a UI
 * selection (project -> suite -> cases -> tool) into concrete CLI steps.
 */
const path = require('path');
const { readJson, resolveFrom } = require('./lib/fs-safe');
const { normalizeEnvironment, resolveStoragePaths, projectAllowed } = require('./environment');

const DEFAULTS = {
  perCaseEtaSec: 45,
  startupOverheadSec: 10,
  historyWindow: 10,
  maxLogLinesInRun: 5000,
  generateExcelAfterRun: true,
  runBothInParallel: false,
};

function compileRegex(source, flags = '', warnings, where) {
  if (!source) return null;
  try {
    return new RegExp(source, flags.replace('g', '')); // never 'g': .test() would become stateful
  } catch (err) {
    warnings.push(`Invalid regex in ${where}: ${err.message}`);
    return null;
  }
}

function loadConfig(configPath, options = {}) {
  const abs = path.resolve(configPath);
  const raw = readJson(abs, null);
  if (!raw) throw new Error(`Config not found or not valid JSON: ${abs}`);

  const baseDir = path.dirname(abs);
  const p = raw.paths || {};
  const warnings = [];
  const environment = normalizeEnvironment(options.environmentName || process.env.ECOSYSTEM_ENV || (raw.environments && raw.environments.default) || 'dev');
  const storagePaths = resolveStoragePaths(baseDir, p, environment);
  const serverRaw = raw.server || {};
  const port = Number(process.env.DASHBOARD_PORT || serverRaw.port || 4600);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid dashboard port "${process.env.DASHBOARD_PORT || serverRaw.port}". Use a number from 1 to 65535.`);

  const cfg = {
    ...raw,
    _configPath: abs,
    _baseDir: baseDir,
    environment,
    server: {
      host: process.env.DASHBOARD_HOST || serverRaw.host || '0.0.0.0',
      port,
      preferredLanIp: process.env.DASHBOARD_LAN_IP || serverRaw.lanIp || '',
    },
    defaults: { ...DEFAULTS, ...(raw.defaults || {}) },
    paths: storagePaths,
    tools: raw.tools || {},
    projects: Array.isArray(raw.projects) ? raw.projects : [],
  };

  // Compile tool regexes once.
  for (const [id, tool] of Object.entries(cfg.tools)) {
    tool._progressRe = compileRegex(tool.progressPattern, '', warnings, `tools.${id}.progressPattern`);
    tool._summaryRes = {};
    for (const [key, src] of Object.entries(tool.summaryPatterns || {})) {
      tool._summaryRes[key] = compileRegex(src, 'i', warnings, `tools.${id}.summaryPatterns.${key}`);
    }
  }

  cfg.issuePatterns = (raw.issuePatterns || [])
    .map((ip, i) => ({ ...ip, re: compileRegex(ip.regex, ip.flags || '', warnings, `issuePatterns[${i}]`) }))
    .filter((ip) => ip.re);

  warnings.push(...validateConfig(cfg));
  cfg._warnings = warnings;
  if (warnings.length) warnings.forEach((w) => console.warn(`[config] ${w}`));
  return cfg;
}

/** Structural checks; returns warnings instead of throwing so the dashboard still starts. */
function validateConfig(cfg) {
  const w = [];
  const seenProjects = new Set();
  for (const proj of cfg.projects) {
    if (!proj.id) { w.push('A project is missing "id".'); continue; }
    if (seenProjects.has(proj.id)) w.push(`Duplicate project id "${proj.id}".`);
    seenProjects.add(proj.id);
    for (const suite of proj.suites || []) {
      if (!suite.id) { w.push(`Project "${proj.id}" has a suite without "id".`); continue; }
      for (const t of suite.allowedTools || []) {
        if (!cfg.tools[t]) w.push(`Suite "${proj.id}/${suite.id}" allows unknown tool "${t}".`);
        const runnable = expandTool(cfg, t).every((x) => suite.commands && suite.commands[x]) || (suite.commands && suite.commands[t]);
        if (!runnable) w.push(`Suite "${proj.id}/${suite.id}" allows "${t}" but has no command for it.`);
      }
      const ids = new Set();
      for (const c of suite.cases || []) {
        if (ids.has(c.id)) w.push(`Duplicate case id "${c.id}" in "${proj.id}/${suite.id}".`);
        ids.add(c.id);
      }
    }
  }
  return w;
}

const findProject = (cfg, projectId) => cfg.projects.find((p) => p.id === projectId) || null;

function findSuite(cfg, projectId, suiteId) {
  const proj = findProject(cfg, projectId);
  return (proj && (proj.suites || []).find((s) => s.id === suiteId)) || null;
}

/** "both" -> ["playwright", "appium"]; anything else -> [tool]. */
function expandTool(cfg, toolId) {
  const t = cfg.tools[toolId];
  return t && Array.isArray(t.composite) ? t.composite : [toolId];
}

/** Case objects for the selection; empty/undefined caseIds means all. */
function selectedCases(suite, caseIds) {
  const all = (suite && suite.cases) || [];
  if (!caseIds || caseIds.length === 0) return all;
  const wanted = new Set(caseIds);
  return all.filter((c) => wanted.has(c.id));
}

function isFullSuite(suite, caseIds) {
  return !caseIds || caseIds.length === 0 || selectedCases(suite, caseIds).length === ((suite && suite.cases) || []).length;
}

/** Check a UI selection; returns { ok, error?, project, suite, cases, tools }. */
function validateSelection(cfg, sel = {}) {
  const project = findProject(cfg, sel.projectId);
  if (!project) return { ok: false, error: `Unknown project "${sel.projectId}".` };
  if (!projectAllowed(project, cfg.environment)) return { ok: false, error: `Project "${project.id}" is not enabled for the ${cfg.environment.name} environment.` };
  const suite = findSuite(cfg, sel.projectId, sel.suiteId);
  if (!suite) return { ok: false, error: `Unknown suite "${sel.suiteId}" in project "${project.id}".` };
  if (!(suite.allowedTools || []).includes(sel.tool)) {
    return { ok: false, error: `Tool "${sel.tool}" is not allowed for suite "${suite.id}".` };
  }
  const cases = selectedCases(suite, sel.caseIds);
  if (sel.caseIds && sel.caseIds.length && cases.length === 0) {
    return { ok: false, error: 'None of the selected test cases exist in this suite.' };
  }
  return { ok: true, project, suite, cases, tools: expandTool(cfg, sel.tool) };
}

const escapeForGrep = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/"/g, '\\"');

function fillTemplate(template, vars) {
  return template.replace(/\{(\w+)\}/g, (m, key) => (key in vars ? vars[key] : m));
}

/**
 * Turn a selection into ordered CLI steps: [{ tool, command, warning? }].
 * Command entries may be a string (whole suite) or { all, filtered }.
 * A composite tool ("both") uses suite.commands.both if present, else one step per sub-tool.
 */
function buildCommands(cfg, sel) {
  const v = validateSelection(cfg, sel);
  if (!v.ok) throw new Error(v.error);
  const { suite, cases } = v;
  const filtered = !isFullSuite(suite, sel.caseIds);
  const vars = {
    projectId: sel.projectId,
    suiteId: sel.suiteId,
    caseIds: cases.map((c) => c.id).join(','),
    grep: cases.map((c) => escapeForGrep(c.grep || c.name)).join('|'),
  };

  const toolsToRun = suite.commands && suite.commands[sel.tool] ? [sel.tool] : v.tools;

  return toolsToRun.map((tool) => {
    const entry = suite.commands && suite.commands[tool];
    if (!entry) throw new Error(`No command configured for tool "${tool}" in suite "${suite.id}".`);
    let template;
    let warning;
    if (typeof entry === 'string') {
      template = entry;
      if (filtered && !template.includes('{')) warning = `No filtered command for ${tool}; the whole suite will run (TEST_CASE_IDS is still set).`;
    } else {
      template = filtered && entry.filtered ? entry.filtered : entry.all;
      if (filtered && !entry.filtered) warning = `No filtered command for ${tool}; the whole suite will run.`;
    }
    return { tool, command: fillTemplate(template, { ...vars, tool }), warning };
  });
}

module.exports = {
  loadConfig,
  validateConfig,
  findProject,
  findSuite,
  expandTool,
  selectedCases,
  isFullSuite,
  validateSelection,
  buildCommands,
};
