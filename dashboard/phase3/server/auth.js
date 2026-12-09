'use strict';
/**
 * Sign-in backend + access gate (login front door, Stages 2-3).
 * mountAuth() registers the endpoints and returns requireAuth, which
 * server.js mounts after them; expired genuine sessions are renewed
 * (not expired) while a test run is in progress.
 *
 *   POST /api/auth/login    { username, password } -> session cookie (12h)
 *   POST /api/auth/logout                          -> clears the cookie
 *   GET  /api/auth/me                              -> { authenticated, username }
 *
 * Rules (user-approved, enforced here AND in public/login.html):
 *   username  at least 5 characters, no whitespace (trimmed, case-sensitive)
 *   password  at least 6 characters, at least 1 number, at least 1 special
 *             character from the allowlist !@#$%^&* — and ONLY letters,
 *             numbers and those specials; anything else (e.g. ;) is rejected.
 *             Comparison is case-sensitive.
 *
 * Storage: dashboard/phase3/data/auth/ (gitignored via data/)
 *   users.json        [{ username, salt, hash, createdAt, updatedAt }]
 *                     scrypt hashes only — plaintext passwords never touch disk
 *   .session-secret   random HMAC key for signing session cookies
 * Override the directory with DASHBOARD_AUTH_DIR (used by tests).
 *
 * CLI (no password ever taken from argv):
 *   node server/auth.js create-user <username>   masked prompt, or env
 *                                                DASHBOARD_USER_PASSWORD
 *   node server/auth.js set-password <username>  masked prompt / env as above
 *   node server/auth.js list-users
 *
 * No new dependencies: Node crypto only.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

const COOKIE_NAME = 'ae_session';
const SESSION_TTL_SEC = 12 * 60 * 60; // 12 hours
const MAX_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_AUTH_DIR = process.env.DASHBOARD_AUTH_DIR
  || path.resolve(__dirname, '..', 'data', 'auth');

/* ------------------------------------------------------------ validation */
function validateUsername(username) {
  if (typeof username !== 'string') return { ok: false, error: 'Username is required.' };
  const u = username.trim();
  if (u.length < 5) return { ok: false, error: 'Username must be at least 5 characters.' };
  if (/\s/.test(u)) return { ok: false, error: 'Username must not contain spaces.' };
  return { ok: true, username: u };
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, error: 'Password is required.' };
  }
  if (password.length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
  if (!/^[A-Za-z0-9!@#$%^&*]+$/.test(password)) {
    return { ok: false, error: 'Password may only contain letters, numbers, and the special characters !@#$%^&*.' };
  }
  if (!/\d/.test(password)) return { ok: false, error: 'Password must contain at least one number.' };
  if (!/[!@#$%^&*]/.test(password)) {
    return { ok: false, error: 'Password must contain at least one special character (!@#$%^&*).' };
  }
  return { ok: true };
}

/* ------------------------------------------------------------ user store */
function usersFile(authDir) { return path.join(authDir, 'users.json'); }

function loadStore(authDir) {
  const file = usersFile(authDir);
  if (!fs.existsSync(file)) return { version: 1, users: [] };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || !Array.isArray(parsed.users)) throw new Error(`Corrupt auth store: ${file}`);
  return parsed;
}

function saveStore(authDir, store) {
  fs.mkdirSync(authDir, { recursive: true });
  const file = usersFile(authDir);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
  fs.renameSync(tmp, file);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

/* Constant-shape dummy so unknown usernames cost the same scrypt work. */
const DUMMY = { salt: 'a'.repeat(32), hash: 'b'.repeat(128) };

function createUser(username, password, { authDir = DEFAULT_AUTH_DIR, overwrite = false } = {}) {
  const u = validateUsername(username);
  if (!u.ok) { const e = new Error(u.error); e.status = 400; throw e; }
  const p = validatePassword(password);
  if (!p.ok) { const e = new Error(p.error); e.status = 400; throw e; }
  const store = loadStore(authDir);
  const existing = store.users.find((x) => x.username === u.username);
  if (existing && !overwrite) {
    const e = new Error(`User "${u.username}" already exists. Use set-password to change it.`);
    e.status = 409;
    throw e;
  }
  const { salt, hash } = hashPassword(password);
  const now = new Date().toISOString();
  if (existing) {
    existing.salt = salt; existing.hash = hash; existing.updatedAt = now;
  } else {
    store.users.push({ username: u.username, salt, hash, createdAt: now, updatedAt: now });
  }
  saveStore(authDir, store);
  return { username: u.username };
}

function findUser(authDir, username) {
  return loadStore(authDir).users.find((x) => x.username === username) || null;
}

/* ------------------------------------------------------------ sessions */
function loadSecret(authDir) {
  const file = path.join(authDir, '.session-secret');
  if (fs.existsSync(file)) {
    const v = fs.readFileSync(file, 'utf8').trim();
    if (v.length >= 32) return v;
  }
  fs.mkdirSync(authDir, { recursive: true });
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

function signToken(username, secret, ttlSec = SESSION_TTL_SEC) {
  const payload = Buffer.from(JSON.stringify({ u: username, exp: Math.floor(Date.now() / 1000) + ttlSec }))
    .toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/* Signature-checked parse. Distinguishes "valid but expired" from
   "invalid" — the Stage 3 gate renews expired sessions mid-run only when
   the signature is genuine. */
function parseToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = crypto.createHmac('sha256', secret).update(payload).digest();
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.u || !data.exp) return null;
    return { username: data.u, exp: data.exp, expired: data.exp < Math.floor(Date.now() / 1000) };
  } catch { return null; }
}

function verifyToken(token, secret) {
  const parsed = parseToken(token, secret);
  return parsed && !parsed.expired ? parsed.username : null;
}

/* Only same-origin absolute paths survive as post-login targets. */
function sanitizeNext(raw) {
  if (typeof raw !== 'string' || !raw) return '/';
  let v = raw;
  try { v = decodeURIComponent(v); } catch { return '/'; }
  if (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\')) return '/';
  if (/[\r\n\t ]/.test(v)) return '/';
  if (v.startsWith('/login')) return '/';
  return v.length > 512 ? '/' : v;
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookieAttrs(req) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `Path=/; HttpOnly; SameSite=Lax${secure}`;
}

/* ------------------------------------------------------------ routes */
function mountAuth(app, { authDir = DEFAULT_AUTH_DIR, isRunActive = () => false } = {}) {
  const secret = loadSecret(authDir);
  const attempts = new Map(); // key -> { count, firstAt, lockedUntil }
  const json = express.json({ limit: '16kb' });
  /* Emergency bypass only: DASHBOARD_AUTH_DISABLED=1 turns the gate off. */
  const authDisabled = process.env.DASHBOARD_AUTH_DISABLED === '1';
  if (authDisabled) console.warn('[auth] WARNING: DASHBOARD_AUTH_DISABLED=1 — sign-in gate is OFF (emergency bypass).');
  const runActive = () => { try { return !!isRunActive(); } catch { return false; } };

  /* Valid-signature session whose user still exists, else null. */
  function resolveSession(req) {
    const parsed = parseToken(parseCookies(req)[COOKIE_NAME], secret);
    if (!parsed || !findUser(authDir, parsed.username)) return null;
    return parsed;
  }

  /* Mid-run renewal (user rule): an expired — or expiring within 5 min —
     genuine session is re-issued for 12h while a run is in progress, so
     nobody is kicked to the login page mid-run. Tampered tokens never
     reach this point (parseToken already rejected them). */
  function renewIfNeeded(req, res, parsed) {
    const expiringSoon = parsed.exp - Math.floor(Date.now() / 1000) < 300;
    if (!runActive() || (!parsed.expired && !expiringSoon)) return false;
    res.setHeader('Set-Cookie',
      `${COOKIE_NAME}=${signToken(parsed.username, secret)}; ${cookieAttrs(req)}; Max-Age=${SESSION_TTL_SEC}`);
    return true;
  }

  const ALLOWED_PATHS = new Set([
    '/login.html', '/login.css', '/styles.css', '/favicon.ico', '/api/health',
    '/api/auth/login', '/api/auth/logout', '/api/auth/me',
  ]);

  /* Stage 3 gate. Mount AFTER mountAuth() so the auth routes themselves
     stay reachable; everything registered afterwards needs a session.
     Browser page loads redirect to login (with ?next=); API/report/SSE
     requests get 401 JSON. */
  function requireAuth(req, res, next) {
    if (authDisabled || ALLOWED_PATHS.has(req.path)) return next();
    const parsed = resolveSession(req);
    if (parsed && (!parsed.expired || runActive())) {
      renewIfNeeded(req, res, parsed);
      req.sessionUser = parsed.username;
      return next();
    }
    const isApi = req.path.startsWith('/api/') || req.path.startsWith('/reports/');
    const wantsHtml = String(req.headers.accept || '').includes('text/html');
    if (isApi || req.method !== 'GET' || !wantsHtml) {
      return res.status(401).json({ error: 'Authentication required.', code: 'AUTH_REQUIRED' });
    }
    return res.redirect(`/login.html?next=${encodeURIComponent(sanitizeNext(req.originalUrl))}`);
  }

  /* Returns the record only while actually locked. Ordinary failed
     attempts are counted by recordFailure but must not block sign-in. */
  function lockState(key) {
    const rec = attempts.get(key);
    if (!rec) return null;
    const now = Date.now();
    if (rec.lockedUntil && rec.lockedUntil > now) return rec;
    if (rec.lockedUntil || now - rec.firstAt > ATTEMPT_WINDOW_MS) {
      attempts.delete(key); // lock expired, or counting window expired
    }
    return null;
  }

  function recordFailure(key) {
    const now = Date.now();
    const rec = attempts.get(key);
    if (!rec || now - rec.firstAt > ATTEMPT_WINDOW_MS) {
      attempts.set(key, { count: 1, firstAt: now, lockedUntil: 0 });
      return;
    }
    rec.count += 1;
    if (rec.count >= MAX_ATTEMPTS) rec.lockedUntil = now + ATTEMPT_WINDOW_MS;
  }

  app.post('/api/auth/login', json, (req, res) => {
    const body = req.body || {};
    const u = validateUsername(body.username);
    if (!u.ok) return res.status(400).json({ error: u.error });
    const p = validatePassword(body.password);
    if (!p.ok) return res.status(400).json({ error: p.error });

    const key = `${req.ip || req.socket.remoteAddress || 'unknown'}|${u.username}`;
    if (lockState(key)) {
      return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
    }

    const user = findUser(authDir, u.username);
    const ok = user
      ? verifyPassword(body.password, user.salt, user.hash)
      : (verifyPassword(body.password, DUMMY.salt, DUMMY.hash), false);

    if (!ok) {
      recordFailure(key);
      return res.status(401).json({ error: 'Invalid username or password.' });
    }

    attempts.delete(key);
    const token = signToken(u.username, secret);
    res.setHeader('Set-Cookie',
      `${COOKIE_NAME}=${token}; ${cookieAttrs(req)}; Max-Age=${SESSION_TTL_SEC}`);
    return res.json({ ok: true, username: u.username });
  });

  app.post('/api/auth/logout', (req, res) => {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; ${cookieAttrs(req)}; Max-Age=0`);
    return res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const parsed = resolveSession(req);
    if (!parsed || (parsed.expired && !runActive())) {
      return res.status(401).json({ authenticated: false });
    }
    renewIfNeeded(req, res, parsed);
    return res.json({ authenticated: true, username: parsed.username });
  });

  return {
    authDir,
    requireAuth,
    getSessionUser: (req) => { const p = resolveSession(req); return p && !p.expired ? p.username : null; },
  };
}

/* ------------------------------------------------------------ CLI */
function promptMasked(label) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      const fromEnv = process.env.DASHBOARD_USER_PASSWORD;
      if (fromEnv) return resolve(fromEnv);
      return reject(new Error('Not an interactive terminal. Set DASHBOARD_USER_PASSWORD in the environment.'));
    }
    process.stdout.write(label);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let value = '';
    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeAllListeners('data');
      process.stdin.pause();
      process.stdout.write('\n');
    };
    process.stdin.on('data', (chunk) => {
      for (const ch of chunk.toString('utf8')) {
        const code = ch.charCodeAt(0);
        if (code === 3) { cleanup(); process.exit(130); }       // Ctrl+C
        else if (code === 13 || code === 10) { cleanup(); return resolve(value); }
        else if (code === 127 || code === 8) { value = value.slice(0, -1); process.stdout.write('\b \b'); }
        else if (code >= 32) { value += ch; process.stdout.write('*'); }
      }
    });
  });
}

async function runCli(argv) {
  const [cmd, username] = argv;
  if (cmd === 'list-users') {
    const { users } = loadStore(DEFAULT_AUTH_DIR);
    console.log(users.length ? users.map((x) => x.username).join('\n') : '(no users)');
    return;
  }
  if (cmd !== 'create-user' && cmd !== 'set-password') {
    console.log('Usage:');
    console.log('  node server/auth.js create-user <username>');
    console.log('  node server/auth.js set-password <username>');
    console.log('  node server/auth.js list-users');
    console.log('Password is prompted masked, or read from DASHBOARD_USER_PASSWORD when non-interactive.');
    process.exitCode = cmd ? 1 : 0;
    return;
  }
  const u = validateUsername(username);
  if (!u.ok) { console.error(u.error); process.exitCode = 1; return; }
  const password = await promptMasked('Password: ');
  if (!process.env.DASHBOARD_USER_PASSWORD) {
    const confirm = await promptMasked('Confirm password: ');
    if (confirm !== password) { console.error('Passwords do not match.'); process.exitCode = 1; return; }
  }
  try {
    createUser(u.username, password, { overwrite: cmd === 'set-password' });
    console.log(`${cmd === 'create-user' ? 'Created' : 'Updated'} user "${u.username}".`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch((err) => { console.error(err.message); process.exitCode = 1; });
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_SEC,
  DEFAULT_AUTH_DIR,
  sanitizeNext,
  validateUsername,
  validatePassword,
  hashPassword,
  verifyPassword,
  createUser,
  findUser,
  mountAuth,
};
