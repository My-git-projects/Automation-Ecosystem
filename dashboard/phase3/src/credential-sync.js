'use strict';
/**
 * Master credential workbook: read before a run, update after a successful rotation.
 *
 * Workbook layout (created by scripts/create-sample-credentials.js):
 *
 *   Index tab:   Project ID | Sheet | Description | Enabled
 *   <project> :  Role | Base URL | Username | Baseline Password | Dynamic Password |
 *                Active Password | Last Changed At | Changed By | Rotation Count | Notes
 *
 *   Active Password holds a formula:  =IF(LEN(<Dynamic>)>0, <Dynamic>, <Baseline>)
 *   Columns are located by header text, so you may reorder or add columns.
 *
 * Safety model for rotations (a rotation that succeeds on the server but is not
 * written down locks the test account out):
 *   1. Before the run, the runner stores the candidate password as "unconfirmed".
 *   2. When the test confirms success, the candidate is promoted to "pending".
 *   3. The workbook is backed up, then updated. On success the pending entry is cleared.
 *   4. If Excel has the workbook open (Windows file lock), the pending entry stays and
 *      getActiveCredential() serves it until flushPending() writes it to the workbook.
 *
 * Alternative source (per project, opt-in): `"credentialSource": "project-info"` in ecosystem.config.json reads
 * the login from the project's own projects/<projectId>/project-info.csv (Category,Key,Value,... rows with
 * auth_email / auth_password / web_app_url / auth_login_url). Read-only: rotation is not supported for it.
 *
 * NOTE: the workbook and pending file hold plaintext test passwords. Keep them out of
 * git (see .gitignore) and use dedicated low-privilege test accounts only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const { ensureDir, readJson, writeJsonAtomic, fileStamp, isFileLockedError } = require('./lib/fs-safe');

const INDEX_SHEET = 'Index';
const COLS = {
  role: 'role',
  baseUrl: 'base url',
  username: 'username',
  baseline: 'baseline password',
  dynamic: 'dynamic password',
  active: 'active password',
  lastChangedAt: 'last changed at',
  changedBy: 'changed by',
  rotationCount: 'rotation count',
  notes: 'notes',
};
const MAX_BACKUPS = 10;

class CredentialError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------------------------------------------------------------- cell helpers

/** Plain text from any ExcelJS cell value (formula result, rich text, hyperlink, date). */
function cellText(cell) {
  const v = cell ? cell.value : null;
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if ('result' in v) return v.result === undefined || v.result === null ? '' : String(v.result);
    if ('formula' in v || 'sharedFormula' in v) return ''; // formula with no cached result
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
    if ('text' in v) return String(v.text);
    if ('error' in v) return '';
  }
  return String(v).trim();
}

/** Map normalized header text -> column number from row 1. */
function headerMap(ws) {
  const map = {};
  ws.getRow(1).eachCell((cell, col) => {
    const key = cellText(cell).toLowerCase().replace(/\s+/g, ' ').trim();
    if (key) map[key] = col;
  });
  return map;
}

function colLetter(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function activeFormula(cols, row) {
  const d = `${colLetter(cols[COLS.dynamic])}${row}`;
  const b = `${colLetter(cols[COLS.baseline])}${row}`;
  return `IF(LEN(${d})>0,${d},${b})`;
}

// ---------------------------------------------------------------- workbook access

async function loadWorkbook(workbookPath) {
  if (!workbookPath || !fs.existsSync(workbookPath)) {
    throw new CredentialError('WORKBOOK_MISSING', `Credential workbook not found: ${workbookPath}. Run "npm run sample:credentials" to create a template.`);
  }
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.readFile(workbookPath);
  } catch (err) {
    throw new CredentialError('WORKBOOK_UNREADABLE', `Cannot read credential workbook: ${err.message}`);
  }
  return wb;
}

/** Refuse a copied/unmarked development workbook in production runs. */
async function assertWorkbookEnvironment(workbookPath, expectedEnvironment) {
  const wb = await loadWorkbook(workbookPath);
  const marker = wb.getWorksheet('_Environment');
  const actual = marker && String(marker.getCell('B1').value || '').trim().toLowerCase();
  if (actual !== expectedEnvironment) {
    throw new CredentialError('ENVIRONMENT_MISMATCH', `Credential workbook is not marked for ${expectedEnvironment}. Create a separate workbook with ECOSYSTEM_ENV=${expectedEnvironment} and "npm run sample:credentials".`);
  }
  return true;
}

/** Sheet name for a project: Index tab first, then a sheet named like the project. */
function resolveSheet(wb, projectId, sheetHint) {
  const index = wb.getWorksheet(INDEX_SHEET);
  if (index) {
    const cols = headerMap(index);
    const idCol = cols['project id'];
    const sheetCol = cols.sheet;
    const enabledCol = cols.enabled;
    if (idCol && sheetCol) {
      for (let r = 2; r <= index.rowCount; r++) {
        const row = index.getRow(r);
        if (cellText(row.getCell(idCol)) !== projectId) continue;
        if (enabledCol && /^(no|false|0)$/i.test(cellText(row.getCell(enabledCol)))) {
          throw new CredentialError('PROJECT_DISABLED', `Project "${projectId}" is disabled in the Index tab.`);
        }
        const ws = wb.getWorksheet(cellText(row.getCell(sheetCol)));
        if (ws) return ws;
      }
    }
  }
  const ws = (sheetHint && wb.getWorksheet(sheetHint)) || wb.getWorksheet(projectId);
  if (!ws) throw new CredentialError('PROJECT_NOT_FOUND', `No credential tab for project "${projectId}" (check the Index tab).`);
  return ws;
}

function findRoleRow(ws, cols, role) {
  const roleCol = cols[COLS.role];
  if (!roleCol) {
    if (ws.rowCount >= 2) return 2; // no Role column: single credential per sheet
    return null;
  }
  for (let r = 2; r <= ws.rowCount; r++) {
    if (cellText(ws.getRow(r).getCell(roleCol)).toLowerCase() === String(role).toLowerCase()) return r;
  }
  return null;
}

function requireColumns(cols, names, sheetName) {
  const missing = names.filter((n) => !cols[n]);
  if (missing.length) throw new CredentialError('BAD_LAYOUT', `Tab "${sheetName}" is missing column(s): ${missing.join(', ')}.`);
}

// ---------------------------------------------------------------- pending store

const pendingKey = (projectId, role) => `${projectId}::${role}`;

function readPending(file) {
  const data = readJson(file, null);
  return data && typeof data === 'object' ? { pending: {}, unconfirmed: {}, ...data } : { pending: {}, unconfirmed: {} };
}

function writePending(file, data) { writeJsonAtomic(file, data); }

/** Called by the runner BEFORE a rotation test starts. */
function storeUnconfirmedCandidate(pendingFile, projectId, role, password, runId) {
  const data = readPending(pendingFile);
  data.unconfirmed[pendingKey(projectId, role)] = { password, runId, createdAt: new Date().toISOString() };
  writePending(pendingFile, data);
}

/** Drop the candidate if the test never touched the server (e.g. failed before the change step). */
function discardUnconfirmedCandidate(pendingFile, projectId, role) {
  const data = readPending(pendingFile);
  delete data.unconfirmed[pendingKey(projectId, role)];
  writePending(pendingFile, data);
}

// ---------------------------------------------------------------- project-info source

const PROJECT_INFO = 'project-info';

/** Minimal CSV parser (quotes, escaped quotes, CRLF, BOM). */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const src = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows.map((r) => r.map((c) => c.trim()));
}

/** key -> value from project-info.csv (Category,Key,Value,... layout, or plain key,value rows). */
function readProjectInfo(file) {
  if (!file || !fs.existsSync(file)) {
    throw new CredentialError('PROJECT_INFO_MISSING', `Project info file not found: ${file}`);
  }
  const rows = parseCsv(fs.readFileSync(file, 'utf8'));
  const header = (rows[0] || []).map((h) => h.toLowerCase());
  const keyCol = header.indexOf('key');
  const valueCol = header.indexOf('value');
  const out = {};
  if (keyCol >= 0 && valueCol >= 0) {
    for (const r of rows.slice(1)) if (r[keyCol] && r[valueCol]) out[r[keyCol].toLowerCase()] = r[valueCol];
  } else {
    for (const r of rows) if (r.length >= 2 && r[0] && r[1]) out[r[0].toLowerCase()] = r[1];
  }
  return out;
}

const pick = (info, keys) => keys.map((k) => info[k]).find(Boolean) || '';

/** Masked e-mail for logs/UI/reports: "a***@domain". */
function maskUser(user) {
  const s = String(user || '');
  const at = s.indexOf('@');
  return at > 0 ? `${s.slice(0, 1)}***${s.slice(at)}` : maskSecret(s);
}

function getProjectInfoCredential(projectId, { projectInfoFile, role = 'default' } = {}) {
  const info = readProjectInfo(projectInfoFile);
  const username = pick(info, ['auth_email', 'email', 'username', 'login', 'auth_username']);
  const password = pick(info, ['auth_password', 'password', 'pass', 'pwd']);
  if (!username || !password) {
    throw new CredentialError('EMPTY_PASSWORD', `project-info.csv for "${projectId}" has no auth_email/auth_password values.`);
  }
  const loginUrl = pick(info, ['auth_login_url', 'login_url']);
  let baseUrl = pick(info, ['web_app_url', 'base_url']);
  if (!baseUrl && loginUrl) { try { baseUrl = new URL(loginUrl).origin; } catch { baseUrl = loginUrl; } }
  return {
    projectId,
    role,
    baseUrl,
    username,
    displayUser: maskUser(username),
    password,
    source: PROJECT_INFO,
    lastChangedAt: null,
    rotationCount: 0,
    rotationSupported: false,
  };
}

/**
 * Path of a project's project-info.csv: project.projectInfoFile (relative to the repository root) or
 * projects/<projectId>/project-info.csv. Repository root = ECOSYSTEM_REPO_ROOT, else two levels above the
 * folder holding ecosystem.config.json (dashboard/phase3 -> repo).
 */
function resolveProjectInfoFile(project, configPath) {
  const repoRoot = process.env.ECOSYSTEM_REPO_ROOT || path.resolve(path.dirname(configPath || '.'), '..', '..');
  const rel = project.projectInfoFile || path.join('projects', project.id, 'project-info.csv');
  return path.isAbsolute(rel) ? rel : path.join(repoRoot, rel);
}

/** Options for getActiveCredential/describeCredential derived from a project entry. */
function sourceOptions(project, configPath) {
  if (project && project.credentialSource === PROJECT_INFO) {
    return { credentialSource: PROJECT_INFO, projectInfoFile: resolveProjectInfoFile(project, configPath) };
  }
  return {};
}

// ---------------------------------------------------------------- public API

/**
 * Credential a test should use right now.
 * Priority: pending rotation (not yet written to workbook) > dynamic > baseline.
 * @returns {Promise<{projectId, role, baseUrl, username, password, source, lastChangedAt, rotationCount}>}
 */
async function getActiveCredential(projectId, { workbookPath, pendingFile, role = 'default', sheet, credentialSource, projectInfoFile } = {}) {
  if (credentialSource === PROJECT_INFO) return getProjectInfoCredential(projectId, { projectInfoFile, role });
  const wb = await loadWorkbook(workbookPath);
  const ws = resolveSheet(wb, projectId, sheet);
  const cols = headerMap(ws);
  requireColumns(cols, [COLS.username, COLS.baseline], ws.name);
  const r = findRoleRow(ws, cols, role);
  if (!r) throw new CredentialError('ROLE_NOT_FOUND', `Role "${role}" not found in tab "${ws.name}".`);
  const row = ws.getRow(r);
  const get = (key) => (cols[key] ? cellText(row.getCell(cols[key])) : '');

  const baseline = get(COLS.baseline);
  const dynamic = get(COLS.dynamic);
  let password = dynamic || baseline; // computed in code: formula results may not be cached
  let source = dynamic ? 'dynamic' : 'baseline';
  let lastChangedAt = get(COLS.lastChangedAt) || null;

  if (pendingFile) {
    const p = readPending(pendingFile).pending[pendingKey(projectId, role)];
    if (p && p.password) { password = p.password; source = 'pending'; lastChangedAt = p.changedAt; }
  }
  if (!password) throw new CredentialError('EMPTY_PASSWORD', `No baseline or dynamic password for "${projectId}/${role}".`);

  return {
    projectId,
    role,
    baseUrl: get(COLS.baseUrl),
    username: get(COLS.username),
    displayUser: get(COLS.username),
    password,
    source,
    lastChangedAt,
    rotationCount: Number(get(COLS.rotationCount)) || 0,
  };
}

/** Same as getActiveCredential but never returns the password (safe for the UI). */
async function describeCredential(projectId, opts = {}) {
  try {
    const c = await getActiveCredential(projectId, opts);
    return { available: true, projectId, role: c.role, username: c.displayUser || c.username, baseUrl: c.baseUrl, source: c.source, lastChangedAt: c.lastChangedAt, rotationCount: c.rotationCount };
  } catch (err) {
    return { available: false, projectId, code: err.code || 'ERROR', message: err.message };
  }
}

/** Projects listed in the Index tab. */
async function listProjects(workbookPath) {
  const wb = await loadWorkbook(workbookPath);
  const index = wb.getWorksheet(INDEX_SHEET);
  if (!index) return wb.worksheets.map((w) => ({ projectId: w.name, sheet: w.name, enabled: true }));
  const cols = headerMap(index);
  const out = [];
  for (let r = 2; r <= index.rowCount; r++) {
    const row = index.getRow(r);
    const id = cellText(row.getCell(cols['project id'] || 1));
    if (!id) continue;
    out.push({
      projectId: id,
      sheet: cellText(row.getCell(cols.sheet || 2)),
      description: cols.description ? cellText(row.getCell(cols.description)) : '',
      enabled: !(cols.enabled && /^(no|false|0)$/i.test(cellText(row.getCell(cols.enabled)))),
    });
  }
  return out;
}

function backupWorkbook(workbookPath, backupDir) {
  ensureDir(backupDir);
  const name = `${path.basename(workbookPath, '.xlsx')}_${fileStamp()}.xlsx`;
  const dest = path.join(backupDir, name);
  fs.copyFileSync(workbookPath, dest);
  // Keep only the newest MAX_BACKUPS files.
  const files = fs.readdirSync(backupDir).filter((f) => f.endsWith('.xlsx')).sort();
  for (const old of files.slice(0, Math.max(files.length - MAX_BACKUPS, 0))) {
    try { fs.unlinkSync(path.join(backupDir, old)); } catch { /* ignore */ }
  }
  return dest;
}

/** Write one rotation into the workbook. Throws on lock; caller keeps it pending. */
async function writeRotationToWorkbook(projectId, role, password, { workbookPath, backupDir, changedBy, changedAt, sheet }) {
  const wb = await loadWorkbook(workbookPath);
  const ws = resolveSheet(wb, projectId, sheet);
  const cols = headerMap(ws);
  requireColumns(cols, [COLS.username, COLS.baseline, COLS.dynamic], ws.name);
  const r = findRoleRow(ws, cols, role);
  if (!r) throw new CredentialError('ROLE_NOT_FOUND', `Role "${role}" not found in tab "${ws.name}".`);
  const row = ws.getRow(r);

  row.getCell(cols[COLS.dynamic]).value = password;
  if (cols[COLS.active]) row.getCell(cols[COLS.active]).value = { formula: activeFormula(cols, r), result: password };
  if (cols[COLS.lastChangedAt]) {
    const c = row.getCell(cols[COLS.lastChangedAt]);
    c.value = new Date(changedAt);
    c.numFmt = 'yyyy-mm-dd hh:mm:ss';
  }
  if (cols[COLS.changedBy]) row.getCell(cols[COLS.changedBy]).value = changedBy;
  if (cols[COLS.rotationCount]) {
    const cur = Number(cellText(row.getCell(cols[COLS.rotationCount]))) || 0;
    row.getCell(cols[COLS.rotationCount]).value = cur + 1;
  }
  row.commit();

  if (backupDir) backupWorkbook(workbookPath, backupDir);
  await wb.xlsx.writeFile(workbookPath); // EBUSY/EPERM here when the file is open in Excel
}

/**
 * Record a successful rotation. Always lands in the pending store first, then the workbook.
 * @returns {Promise<{ workbookUpdated: boolean, pending: boolean, message: string }>}
 */
async function recordRotation(projectId, newPassword, { workbookPath, pendingFile, backupDir, role = 'default', changedBy, sheet } = {}) {
  if (!newPassword) throw new CredentialError('EMPTY_PASSWORD', 'recordRotation: newPassword is empty.');
  const changedAt = new Date().toISOString();
  const by = changedBy || `test-run@${os.hostname()}`;
  const key = pendingKey(projectId, role);

  // 1) Durable first.
  if (pendingFile) {
    const data = readPending(pendingFile);
    data.pending[key] = { password: newPassword, changedAt, changedBy: by, sheet: sheet || null };
    delete data.unconfirmed[key];
    writePending(pendingFile, data);
  }

  // 2) Workbook.
  try {
    await writeRotationToWorkbook(projectId, role, newPassword, { workbookPath, backupDir, changedBy: by, changedAt, sheet });
  } catch (err) {
    const locked = isFileLockedError(err);
    return {
      workbookUpdated: false,
      pending: Boolean(pendingFile),
      message: locked
        ? 'Workbook is open in another program. The new credential is kept as pending and will be written on the next sync.'
        : `Workbook update failed (${err.message}). The new credential is kept as pending.`,
    };
  }

  // 3) Clear pending.
  if (pendingFile) {
    const data = readPending(pendingFile);
    delete data.pending[key];
    writePending(pendingFile, data);
  }
  return { workbookUpdated: true, pending: false, message: 'Workbook updated with the new credential.' };
}

/** Promote a confirmed candidate (from storeUnconfirmedCandidate) and record it. */
async function commitCandidate(projectId, role, opts) {
  const data = readPending(opts.pendingFile);
  const cand = data.unconfirmed[pendingKey(projectId, role)];
  if (!cand) throw new CredentialError('NO_CANDIDATE', `No unconfirmed candidate for "${projectId}/${role}".`);
  return recordRotation(projectId, cand.password, { ...opts, role });
}

/** Retry writing every pending rotation into the workbook (call on startup / before runs). */
async function flushPending({ workbookPath, pendingFile, backupDir } = {}) {
  const data = readPending(pendingFile);
  const results = [];
  for (const [key, p] of Object.entries(data.pending)) {
    const [projectId, role] = key.split('::');
    try {
      await writeRotationToWorkbook(projectId, role, p.password, { workbookPath, backupDir, changedBy: p.changedBy, changedAt: p.changedAt, sheet: p.sheet });
      const fresh = readPending(pendingFile);
      delete fresh.pending[key];
      writePending(pendingFile, fresh);
      results.push({ key, written: true });
    } catch (err) {
      results.push({ key, written: false, reason: err.message });
    }
  }
  return results;
}

/** Environment variables handed to the test process. */
function credentialEnv(cred) {
  if (!cred) return {};
  return {
    BASE_URL: cred.baseUrl || '',
    TEST_USERNAME: cred.username || '',
    TEST_PASSWORD: cred.password || '',
    TEST_CREDENTIAL_SOURCE: cred.source || '',
  };
}

/** Random password with upper, lower, digit and symbol. Adjust to the app's policy. */
function generateCandidatePassword(length = 16) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%^*-_=+'];
  const all = sets.join('');
  const pick = (s) => s[crypto.randomInt(s.length)];
  const chars = sets.map(pick);
  while (chars.length < Math.max(length, 8)) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

const maskSecret = (s) => (s ? `${String(s).slice(0, 1)}${'•'.repeat(Math.min(String(s).length - 1, 8))}` : '');

module.exports = {
  CredentialError,
  assertWorkbookEnvironment,
  getActiveCredential,
  describeCredential,
  resolveProjectInfoFile,
  sourceOptions,
  PROJECT_INFO,
  listProjects,
  recordRotation,
  commitCandidate,
  flushPending,
  storeUnconfirmedCandidate,
  discardUnconfirmedCandidate,
  credentialEnv,
  generateCandidatePassword,
  maskSecret,
  _internals: { cellText, headerMap, colLetter, activeFormula, COLS, INDEX_SHEET, parseCsv, readProjectInfo, maskUser },
};
