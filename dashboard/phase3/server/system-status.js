'use strict';
/**
 * ADDITIVE, READ-ONLY route for the top-bar status pills and the
 * "Latest run & handoff" card:  GET /api/system/status
 *
 * Mount in server/server.js (one line, after `const runner = ...`):
 *   require('./system-status').mountSystemStatus(app, { getConfig: () => config, runner });
 *
 * Never writes anything. HANDOFF.md and shared-state/STATUS.json are only read.
 * Results are cached for 8 s so `adb devices` isn't spawned on every poll.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');

const CACHE_MS = 8000;
let cache = { at: 0, data: null, inflight: null };

function run(cmd, args, cwd, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : String(stdout || '').trim());
    });
  });
}

function portOpen(port, host = '127.0.0.1', timeout = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeout, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

async function adbStatus() {
  const out = await run('adb', ['devices']);
  if (out === null) return { state: 'unavailable', devices: [], label: 'Not found' };
  const devices = out.split(/\r?\n/).slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 2 && p[1] === 'device')
    .map((p) => p[0]);
  return {
    state: devices.length ? 'ok' : 'idle',
    devices,
    label: devices.length ? `${devices.length} device${devices.length > 1 ? 's' : ''}` : 'No device',
  };
}

/** Excel holds an exclusive lock on Windows; opening r+ fails with EBUSY/EPERM. */
function workbookLock(file) {
  if (!file || !fs.existsSync(file)) return 'missing';
  try {
    const fd = fs.openSync(file, 'r+');
    fs.closeSync(fd);
    return 'free';
  } catch (err) {
    return ['EBUSY', 'EPERM', 'EACCES'].includes(err.code) ? 'locked' : 'unknown';
  }
}

function pendingRotations(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.keys(d.pending || {}).length;
  } catch { return 0; }
}

/** Lightweight HANDOFF.md digest: last-updated line, agent, newest section, open items. */
function handoffDigest(root) {
  const file = path.join(root, 'HANDOFF.md');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const pick = (re) => { const m = text.match(re); return m ? m[1].trim() : null; };
  const headings = [...text.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1].trim())
    .filter((h) => !/^(last updated|phase summary|next steps|blockers)/i.test(h));
  const open = [...text.matchAll(/^- \[ \]\s+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 3);
  const nextStep = pick(/Exact next step:\s*(.+)/i);
  return {
    lastUpdated: pick(/\*\*Date:\*\*\s*(.+)/),
    lastAgent: pick(/\*\*Last Active Agent:\*\*\s*(.+)/),
    latestSection: headings.length ? headings[headings.length - 1] : null,
    openItems: open,
    nextStep: nextStep ? nextStep.slice(0, 220) : null,
    modifiedAt: fs.statSync(file).mtime.toISOString(),
  };
}

async function collect(config, runner) {
  const root = config.paths.workspaceRoot;
  const [branch, appiumUp, adb] = await Promise.all([
    run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root)
      .then((b) => b || run('git', ['symbolic-ref', '--short', 'HEAD'], root)), // fallback: branch with no commits yet
    portOpen(4723),
    adbStatus(),
  ]);
  let statusFile = null;
  try { statusFile = JSON.parse(fs.readFileSync(config.paths.statusFile, 'utf8')); } catch { /* optional */ }
  return {
    checkedAt: new Date().toISOString(),
    branch: branch || null,
    appium: { state: appiumUp ? 'ok' : 'down', label: appiumUp ? ':4723 listening' : 'Stopped' },
    adb,
    lock: {
      runner: runner && runner.isRunning() ? 'locked' : 'free',
      workbook: workbookLock(config.paths.credentialWorkbook),
      pendingRotations: pendingRotations(config.paths.pendingCredentials),
    },
    handoff: handoffDigest(root),
    statusLastRun: statusFile && statusFile.testDashboard ? statusFile.testDashboard.lastRun : (statusFile && statusFile.lastRun) || null,
  };
}

function mountSystemStatus(app, { getConfig, runner }) {
  app.get('/api/system/status', async (req, res) => {
    try {
      const fresh = Date.now() - cache.at < CACHE_MS && cache.data;
      if (!fresh) {
        cache.inflight = cache.inflight || collect(getConfig(), runner).finally(() => { cache.inflight = null; });
        cache.data = await cache.inflight;
        cache.at = Date.now();
      }
      // Runner lock is cheap and changes fast; never serve it from cache.
      res.json({ ...cache.data, lock: { ...cache.data.lock, runner: runner && runner.isRunning() ? 'locked' : 'free' } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}

module.exports = { mountSystemStatus };
