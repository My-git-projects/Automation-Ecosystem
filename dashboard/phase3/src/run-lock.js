'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

function lockPath(config) {
  return path.join(config.paths.workspaceRoot, 'shared-state', '.dashboard-run.lock');
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function acquire(config, runId) {
  const file = lockPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = { pid: process.pid, host: os.hostname(), runId, environment: config.environment.name, startedAt: new Date().toISOString() };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      try { fs.writeFileSync(fd, JSON.stringify(record, null, 2)); } finally { fs.closeSync(fd); }
      return { file, record };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const existing = readLock(file);
      if (!existing || !existing.pid || !existing.host) throw new Error(`Run lock exists but is unreadable; inspect and remove it only if no run is active: ${file}`);
      if (existing.host !== os.hostname() || pidIsAlive(existing.pid)) {
        throw new Error(`Another dashboard run is active (${existing.environment || 'unknown'}; PID ${existing.pid}; ${existing.host}). Wait for it to finish before starting another run.`);
      }
      try { fs.unlinkSync(file); } catch (unlinkErr) { if (unlinkErr.code !== 'ENOENT') throw unlinkErr; }
    }
  }
  throw new Error('Could not acquire the shared dashboard run lock.');
}

function release(lock) {
  if (!lock || !lock.file) return;
  const existing = readLock(lock.file);
  if (existing && existing.pid === lock.record.pid && existing.runId === lock.record.runId) {
    try { fs.unlinkSync(lock.file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

function inspect(config) {
  const file = lockPath(config);
  if (!fs.existsSync(file)) return { busy: false, file };
  const record = readLock(file);
  if (!record || !record.pid || !record.host) return { busy: true, stale: false, file, error: 'Run lock is unreadable; manual inspection required.' };
  if (record.host !== os.hostname() || pidIsAlive(record.pid)) return { busy: true, stale: false, file, record };
  return { busy: false, stale: true, file, record };
}

module.exports = { acquire, release, inspect, lockPath };
