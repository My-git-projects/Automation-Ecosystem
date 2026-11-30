'use strict';
/**
 * Small filesystem helpers that never throw on "file missing" and write JSON
 * atomically (temp file + rename) so a crash mid-write can't corrupt history
 * or STATUS.json.
 */
const fs = require('fs');
const path = require('path');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Read JSON; returns `fallback` if the file is missing, empty or invalid. */
function readJson(file, fallback = null) {
  try {
    if (!file || !fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); // strip BOM (Notepad on Windows)
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.warn(`[fs-safe] Could not read ${file}: ${err.message}`);
    return fallback;
  }
}

/** Write JSON via a temp file, then rename over the target. */
function writeJsonAtomic(file, data) {
  ensureDir(path.dirname(file));
  const body = JSON.stringify(data, null, 2);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows can refuse the rename if antivirus/indexer holds the file; fall back to a direct write.
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    fs.writeFileSync(file, body, 'utf8');
  }
  return file;
}

/** Resolve `p` relative to `baseDir` unless it is already absolute. */
function resolveFrom(baseDir, p) {
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

/** Timestamp safe for Windows file names (no colons). */
function fileStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

/** True for the errors Windows raises when Excel (or another app) has a file open. */
function isFileLockedError(err) {
  return Boolean(err && ['EBUSY', 'EPERM', 'EACCES'].includes(err.code));
}

module.exports = { ensureDir, readJson, writeJsonAtomic, resolveFrom, fileStamp, isFileLockedError };
