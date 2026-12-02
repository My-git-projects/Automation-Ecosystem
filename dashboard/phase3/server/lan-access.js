'use strict';
/**
 * LAN access for phones and other devices on the same Wi-Fi.
 *
 *   npm run dashboard        -> all interfaces, protected by an access key
 *   npm run dashboard:lan    -> same binding, explicit LAN startup mode
 *
 * The dashboard can start and stop runs, so LAN mode never opens it freely:
 *   - Requests from this PC (loopback) pass through untouched.
 *   - Requests from other devices must come from a private network address
 *     (192.168.x.x, 10.x.x.x, 172.16-31.x.x, IPv6 link-local/unique-local).
 *   - They must also present the access key once, via the link printed at startup
 *     (…/?key=XXXX). The server then sets an HttpOnly cookie for one year and
 *     redirects to the clean URL, so the key doesn't stay in the address bar.
 *
 * The key is stored outside the repo (%USERPROFILE%\.automation-ecosystem\lan-access-key)
 * so it survives restarts and is never committed. Delete that file to rotate it,
 * or set DASHBOARD_LAN_KEY to choose your own. DASHBOARD_LAN_ALLOW adds extra address
 * prefixes (comma-separated), e.g. "100." for a Tailscale/VPN network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const COOKIE = 'ae_lan';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
const KEY_FILE = path.join(os.homedir(), '.automation-ecosystem', 'lan-access-key');

function loadOrCreateKey() {
  if (process.env.DASHBOARD_LAN_KEY && process.env.DASHBOARD_LAN_KEY.length >= 12) return process.env.DASHBOARD_LAN_KEY;
  try {
    const k = fs.readFileSync(KEY_FILE, 'utf8').trim();
    if (k.length >= 12) return k;
  } catch { /* create below */ }
  const key = crypto.randomBytes(12).toString('base64url');
  fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
  fs.writeFileSync(KEY_FILE, key, { encoding: 'utf8', mode: 0o600 });
  return key;
}

const strip = (addr) => String(addr || '').replace(/^::ffff:/, '');
const isLoopback = (addr) => ['127.0.0.1', '::1'].includes(strip(addr)) || strip(addr).startsWith('127.');

// Optional extra address prefixes, e.g. DASHBOARD_LAN_ALLOW=100.  for Tailscale (100.64.0.0/10).
const EXTRA_PREFIXES = String(process.env.DASHBOARD_LAN_ALLOW || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

function isPrivate(addr) {
  const a = strip(addr).toLowerCase();
  if (EXTRA_PREFIXES.some((p) => a.startsWith(p))) return true;
  if (/^10\./.test(a) || /^192\.168\./.test(a)) return true;
  const m = a.match(/^172\.(\d+)\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return a.startsWith('fe80:') || a.startsWith('fc') || a.startsWith('fd');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

const DENIED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Access key needed</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0B1120;color:#F1F5F9;font:16px/1.5 "Segoe UI",system-ui,sans-serif;padding:1.5rem}
main{max-width:26rem}h1{font-size:1.5rem;margin:0 0 .5rem}p{color:#8794AB}code{color:#8EA6F9}</style></head>
<body><main><h1>Access key needed</h1><p>Open the full LAN authorization link printed in the dashboard terminal on your PC. After it redirects, bookmark the clean URL. Authorization is remembered in this browser for one year.</p><p>If this appears again, the browser may have cleared site data, the laptop's LAN IP may have changed, or this is a different browser profile. Use the authorization link again, then bookmark the reserved-IP URL.</p></main></body></html>`;

/** Express middleware. Mount before static files and API routes. */
function lanGuard(key) {
  return (req, res, next) => {
    const addr = req.socket.remoteAddress;
    if (isLoopback(addr)) return next();
    if (!isPrivate(addr)) return res.status(403).type('text/plain').send('Only devices on your local network can open this dashboard.');

    const fromQuery = typeof req.query.key === 'string' ? req.query.key : null;
    if (fromQuery && safeEqual(fromQuery, key)) {
      const expires = new Date(Date.now() + COOKIE_MAX_AGE * 1000).toUTCString();
      res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE}; Expires=${expires}`);
      if (req.method === 'GET' && !req.path.startsWith('/api/')) {
        const url = new URL(req.originalUrl, 'http://x');
        url.searchParams.delete('key');
        return res.redirect(302, url.pathname + (url.search || ''));
      }
      return next();
    }
    if (safeEqual(readCookie(req, COOKIE), key) || safeEqual(req.get('x-access-key'), key)) return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Access key required. Open the LAN link printed in the dashboard terminal.' });
    return res.status(401).type('html').send(DENIED_PAGE);
  };
}

function lanAddresses() {
  const out = [];
  const includeVirtual = process.env.DASHBOARD_LAN_INCLUDE_VIRTUAL === '1';
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!includeVirtual && /vEthernet|WSL|VirtualBox|VMware|Docker|Hyper-V/i.test(name)) continue;
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal && isPrivate(i.address)) out.push({ name, address: i.address });
    }
  }
  return out;
}

/**
 * Decide the bind address and install the guard.
 * @returns {{ host: string, lan: boolean, urls: string[] }}
 */
function setupLanAccess(app, { configHost = '127.0.0.1', port, lan, preferredLanIp }) {
  const hostIsLoopback = ['localhost', '::1'].includes(String(configHost).toLowerCase()) || /^127\./.test(String(configHost));
  const networkExposed = Boolean(lan || !hostIsLoopback);
  if (!networkExposed) return { host: configHost, lan: false, urls: [] };
  const key = loadOrCreateKey();
  app.use(lanGuard(key));
  const detected = lanAddresses();
  const wantedIp = String(preferredLanIp || '').trim();
  if (wantedIp && !isPrivate(wantedIp)) console.warn(`[LAN] DASHBOARD_LAN_IP "${wantedIp}" is not a private IPv4 address; ignoring it.`);
  if (wantedIp && isPrivate(wantedIp) && !detected.some((a) => a.address === wantedIp)) {
    console.warn(`[LAN] Preferred address ${wantedIp} is not active on this PC. Reserve it for the Wi-Fi adapter, then reconnect; showing detected addresses instead.`);
  }
  detected.sort((a, b) => Number(b.address === wantedIp) - Number(a.address === wantedIp));
  const addresses = detected.map((a) => ({
    ...a,
    url: `http://${a.address}:${port}`,
    accessUrl: `http://${a.address}:${port}/?key=${encodeURIComponent(key)}`,
  }));
  return { host: lan ? '0.0.0.0' : configHost, lan: true, addresses, urls: addresses.map((a) => a.accessUrl), keyFile: process.env.DASHBOARD_LAN_KEY ? 'DASHBOARD_LAN_KEY' : KEY_FILE };
}

module.exports = { setupLanAccess, _internals: { isPrivate, isLoopback, safeEqual, COOKIE_MAX_AGE } };
