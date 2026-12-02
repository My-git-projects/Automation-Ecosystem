'use strict';

const fs = require('fs');
const path = require('path');
const { resolveFrom } = require('./lib/fs-safe');

const VALID_ENVIRONMENTS = new Set(['dev', 'test', 'prod']);
const TEST_ONLY_PROJECTS = new Set(['local-sandbox']);

function normalizeEnvironment(value) {
  const name = String(value || 'dev').trim().toLowerCase();
  if (!VALID_ENVIRONMENTS.has(name)) throw new Error(`Unknown ECOSYSTEM_ENV "${name}". Use dev, test, or prod.`);
  return { name, dataScope: name === 'prod' ? 'prod' : 'dev-test' };
}

function isWithin(parent, candidate) {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function resolveStoragePaths(baseDir, rawPaths, environment) {
  const p = rawPaths || {};
  const productionRoot = resolveFrom(baseDir, p.productionRoot || './data/environments/prod');
  if (environment.name === 'prod') {
    const nonProdPaths = [
      p.historyDir || './data/runs', p.logsDir || './data/logs', p.reportsDir || './reports',
      p.credentialWorkbook || './data/credentials/master-credentials.xlsx',
      p.pendingCredentials || './data/credentials/pending-rotations.json',
      p.credentialBackups || './data/credentials/backups',
    ].map((value) => resolveFrom(baseDir, value));
    if (nonProdPaths.some((value) => isWithin(productionRoot, value) || isWithin(value, productionRoot))) {
      throw new Error('Production storage overlaps a dev/test data path. Choose a separate paths.productionRoot.');
    }
    const paths = {
      environmentRoot: productionRoot,
      productionRoot,
      historyDir: path.join(productionRoot, 'runs'),
      logsDir: path.join(productionRoot, 'logs'),
      reportsDir: path.join(productionRoot, 'reports'),
      credentialWorkbook: path.join(productionRoot, 'credentials', 'master-credentials.xlsx'),
      pendingCredentials: path.join(productionRoot, 'credentials', 'pending-rotations.json'),
      credentialBackups: path.join(productionRoot, 'credentials', 'backups'),
      environmentManifest: path.join(productionRoot, 'environment.json'),
      statusFile: p.statusFile ? resolveFrom(baseDir, p.statusFile) : '',
      workspaceRoot: resolveFrom(baseDir, p.workspaceRoot || '.'),
    };
    for (const key of ['historyDir', 'logsDir', 'reportsDir', 'credentialWorkbook', 'pendingCredentials', 'credentialBackups', 'environmentManifest']) {
      if (!isWithin(productionRoot, paths[key])) throw new Error(`Production ${key} must stay inside ${productionRoot}.`);
    }
    return paths;
  }
  return {
    environmentRoot: resolveFrom(baseDir, './data'),
    productionRoot,
    workspaceRoot: resolveFrom(baseDir, p.workspaceRoot || '.'),
    historyDir: resolveFrom(baseDir, p.historyDir || './data/runs'),
    logsDir: resolveFrom(baseDir, p.logsDir || './data/logs'),
    reportsDir: resolveFrom(baseDir, p.reportsDir || './reports'),
    credentialWorkbook: resolveFrom(baseDir, p.credentialWorkbook || './data/credentials/master-credentials.xlsx'),
    pendingCredentials: resolveFrom(baseDir, p.pendingCredentials || './data/credentials/pending-rotations.json'),
    credentialBackups: resolveFrom(baseDir, p.credentialBackups || './data/credentials/backups'),
    environmentManifest: '',
    statusFile: p.statusFile ? resolveFrom(baseDir, p.statusFile) : '',
  };
}

function projectAllowed(project, environment) {
  if (!project || !environment) return false;
  if (environment.name === 'prod' && (project.testOnly || TEST_ONLY_PROJECTS.has(project.id))) return false;
  if (Array.isArray(project.environments) && !project.environments.includes(environment.name)) return false;
  return true;
}

function buildRunnerEnvironment(parentEnv, environment, credentialVars = {}) {
  const inherited = { ...(parentEnv || {}) };
  if (environment.name === 'prod') {
    const sensitive = /(pass(word)?|secret|token|api.?key|credential|username|email|base.?url|^test_|^dev_|^qa_|^stage_)/i;
    for (const key of Object.keys(inherited)) if (sensitive.test(key)) delete inherited[key];
    for (const [key, value] of Object.entries(parentEnv || {})) {
      if (key.startsWith('PROD_')) inherited[key.slice(5)] = value;
    }
    for (const key of Object.keys(inherited)) if (key.startsWith('PROD_')) delete inherited[key];
  }
  return {
    ...inherited,
    ...credentialVars,
    ECOSYSTEM_ENV: environment.name,
    ECOSYSTEM_DATA_SCOPE: environment.dataScope,
  };
}

function assertProductionReady(config) {
  if (config.environment.name !== 'prod') return;
  const marker = config.paths.environmentManifest;
  let data;
  try { data = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch {
    throw new Error(`Production storage is not initialized. Review it, then run "npm run environment:init-prod" before starting production runs. (${marker})`);
  }
  if (data.environment !== 'prod' || data.dataScope !== 'prod') {
    throw new Error(`Production storage marker mismatch at ${marker}; refusing to run.`);
  }
  try {
    if (fs.lstatSync(config.paths.productionRoot).isSymbolicLink()) throw new Error(`Production root is a symbolic link/junction: ${config.paths.productionRoot}`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const target of Object.values(config.paths)) {
    if (!target || !isWithin(config.paths.productionRoot, target)) continue;
    let current = config.paths.productionRoot;
    const rel = path.relative(current, target);
    for (const part of rel.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`Production storage contains a symbolic link/junction: ${current}`);
      } catch (err) {
        if (err.code === 'ENOENT') break;
        throw err;
      }
    }
  }
}

module.exports = { normalizeEnvironment, resolveStoragePaths, projectAllowed, buildRunnerEnvironment, assertProductionReady, isWithin, TEST_ONLY_PROJECTS };
