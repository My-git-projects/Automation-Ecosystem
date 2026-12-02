#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { loadConfig } = require('../src/config');
const { ensureDir, writeJsonAtomic } = require('../src/lib/fs-safe');
const { isWithin, TEST_ONLY_PROJECTS } = require('../src/environment');

const cfg = loadConfig(process.env.ECOSYSTEM_CONFIG || path.resolve(__dirname, '..', 'ecosystem.config.json'));
const command = process.argv[2] || 'status';
const root = cfg.paths.productionRoot;
const markerFile = path.join(root, 'environment.json');
const STAMP = new Date().toISOString().replace(/[:.]/g, '-');
const testOnlyProjectIds = new Set([
  ...TEST_ONLY_PROJECTS,
  ...cfg.projects.filter((project) => project.testOnly || (Array.isArray(project.environments) && !project.environments.includes('prod'))).map((project) => project.id),
]);

function filesBelow(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isSymbolicLink()) { files.push(full); continue; }
    if (item.isDirectory()) files.push(...filesBelow(full));
    else if (item.isFile()) files.push(full);
  }
  return files;
}

function safeRelative(base, file) {
  if (!isWithin(base, file)) throw new Error(`Refusing path outside data root: ${file}`);
  return path.relative(base, file);
}

function hasDevMarker(text) {
  return /local-sandbox|sample-valid-form|sample-invalid-phone|dev-test fixture|environment=(?:dev|test);\s*dataScope=dev-test/i.test(text);
}

async function workbookIsClean(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  if (/master-credentials/i.test(path.basename(file))) {
    const marker = wb.getWorksheet('_Environment');
    const index = wb.getWorksheet('Index');
    if (!marker || String(marker.getCell('B1').value || '').trim().toLowerCase() !== 'prod' || !index) return false;
    for (let row = 2; row <= index.rowCount; row++) if (testOnlyProjectIds.has(String(index.getRow(row).getCell(1).value || '').trim())) return false;
    return true;
  }
  const ws = wb.getWorksheet('Summary') || wb.getWorksheet('Run History');
  if (!ws) return false;
  const headers = new Map();
  ws.getRow(1).eachCell((cell, col) => headers.set(String(cell.value || '').trim().toLowerCase(), col));
  const envCol = headers.get('environment');
  const projectCol = headers.get('project id');
  if (!envCol) return false;
  for (let row = 2; row <= ws.rowCount; row++) {
    const value = String(ws.getRow(row).getCell(envCol).value || '').trim().toLowerCase();
    if (value && value !== 'prod') return false;
    if (projectCol && testOnlyProjectIds.has(String(ws.getRow(row).getCell(projectCol).value || '').trim())) return false;
  }
  return true;
}

async function isUnsafe(file) {
  if (fs.lstatSync(file).isSymbolicLink()) return true;
  const ext = path.extname(file).toLowerCase();
  if (file === markerFile) {
    try {
      const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
      return marker.environment !== 'prod' || marker.dataScope !== 'prod';
    } catch { return true; }
  }
  if (ext === '.xlsx') {
    try { return !(await workbookIsClean(file)); } catch { return true; }
  }
  const text = fs.readFileSync(file, 'utf8');
  if (ext === '.json') {
    try {
      const value = JSON.parse(text);
      if (value && value.runId) {
        return !value.environment || value.environment.name !== 'prod' || value.environment.dataScope !== 'prod' || testOnlyProjectIds.has(value.projectId);
      }
    } catch { return true; }
  }
  if (!['.json', '.log', '.csv', '.xlsx'].includes(ext)) return true;
  if (ext === '.log' && !/environment=prod;\s*dataScope=prod/i.test(text.split(/\r?\n/, 1)[0] || '')) return true;
  if (ext === '.csv') {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const headers = (lines.shift() || '').split(',').map((value) => value.trim().toLowerCase());
    const envIndex = headers.indexOf('environment');
    const projectIndex = headers.indexOf('project id');
    if (envIndex < 0) return true;
    for (const line of lines) {
      if (!line.trim()) continue;
      const columns = line.split(',');
      const value = (columns[envIndex] || '').replace(/^"|"$/g, '').trim().toLowerCase();
      if (value && value !== 'prod') return true;
      if (projectIndex >= 0 && testOnlyProjectIds.has((columns[projectIndex] || '').replace(/^"|"$/g, '').trim())) return true;
    }
  }
  return hasDevMarker(text);
}

async function scrubProd({ dryRun = false } = {}) {
  const suspicious = [];
  for (const file of filesBelow(root)) if (await isUnsafe(file)) suspicious.push(file);
  if (!suspicious.length) {
    console.log(`Production data check: clean (${root})`);
    return 0;
  }
  const quarantine = path.join(path.dirname(root), 'quarantine', `prod-scrub-${STAMP}`);
  if (dryRun) {
    console.log(`Production data check: ${suspicious.length} item(s) need quarantine (dry run).`);
    suspicious.forEach((file) => console.log(`  ${safeRelative(root, file)}`));
    return suspicious.length;
  }
  for (const file of suspicious) {
    const destination = path.join(quarantine, safeRelative(root, file));
    ensureDir(path.dirname(destination));
    fs.renameSync(file, destination);
    console.log(`Quarantined: ${safeRelative(root, file)}`);
  }
  console.log(`Production data scrub complete. Quarantined ${suspicious.length} item(s) outside the production store: ${quarantine}`);
  return suspicious.length;
}

function resetDevTest() {
  if (cfg.environment.name === 'prod') throw new Error('Dev/test reset is disabled while ECOSYSTEM_ENV=prod.');
  const archiveRoot = path.join(path.dirname(root), 'archives', 'dev-test', STAMP);
  const targets = [cfg.paths.historyDir, cfg.paths.logsDir, cfg.paths.reportsDir];
  for (const target of targets) {
    if (isWithin(root, target) || isWithin(target, root)) throw new Error(`Refusing to reset a path overlapping production storage: ${target}`);
  }
  let archived = 0;
  for (const target of targets) {
    for (const file of filesBelow(target)) {
      if (path.basename(file) === '.gitkeep') continue;
      const rel = path.relative(path.resolve(target), path.resolve(file));
      const dest = path.join(archiveRoot, path.basename(target), rel);
      if (!isWithin(archiveRoot, dest)) throw new Error(`Unsafe archive path: ${dest}`);
      ensureDir(path.dirname(dest));
      fs.renameSync(file, dest);
      archived += 1;
    }
    ensureDir(target);
  }
  console.log(`Archived ${archived} dev/test run, log, and report file(s) to ${archiveRoot}. Production storage and credentials were not touched.`);
}

function initProd() {
  if (cfg.environment.name !== 'prod') throw new Error('Set ECOSYSTEM_ENV=prod before initializing production storage.');
  if (fs.existsSync(markerFile)) {
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    if (marker.environment !== 'prod' || marker.dataScope !== 'prod') throw new Error(`Existing production marker is invalid: ${markerFile}`);
    console.log(`Production storage is already initialized: ${root}`);
    return;
  }
  try { if (fs.lstatSync(root).isSymbolicLink()) throw new Error(`Production root is a symbolic link/junction: ${root}`); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const existing = filesBelow(root);
  if (existing.length) throw new Error(`Production directory contains ${existing.length} file(s). Run "npm run environment:scrub-prod" first, review its report, then initialize.`);
  ensureDir(root);
  writeJsonAtomic(markerFile, { environment: 'prod', dataScope: 'prod', createdAt: new Date().toISOString(), schemaVersion: 1 });
  for (const dir of [cfg.paths.historyDir, cfg.paths.logsDir, cfg.paths.reportsDir, path.dirname(cfg.paths.credentialWorkbook), cfg.paths.credentialBackups]) ensureDir(dir);
  console.log(`Initialized isolated production storage: ${root}`);
}

(async () => {
  if (command === 'status') {
    console.log(`Runtime environment: ${cfg.environment.name}`);
    console.log(`Shared data scope: ${cfg.environment.dataScope}`);
    console.log(`Run history: ${cfg.paths.historyDir}`);
    console.log(`Logs: ${cfg.paths.logsDir}`);
    console.log(`Reports: ${cfg.paths.reportsDir}`);
    console.log(`Credentials: ${cfg.paths.credentialWorkbook}`);
    console.log(`Production marker: ${fs.existsSync(markerFile) ? 'present' : 'not initialized'}`);
  } else if (command === 'reset-dev-test') resetDevTest();
  else if (command === 'init-prod') initProd();
  else if (command === 'scrub-prod') await scrubProd({ dryRun: process.argv.includes('--dry-run') });
  else throw new Error('Use status, reset-dev-test, init-prod, or scrub-prod [--dry-run].');
})().catch((err) => { console.error(`Environment maintenance failed: ${err.message}`); process.exitCode = 1; });
