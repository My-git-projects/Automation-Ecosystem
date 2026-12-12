// Home Server Android (Capacitor) - launch + login smoke spec.
//
// LOCATOR FINDINGS (verified live 2026-12-12, DN2101/Android 13):
// - Native context is useless for content: `uiautomator dump` / Appium native source
//   expose a single opaque node `com.family.homeserver:id/webview`
//   (android.webkit.WebView, no children, no text). Accessibility-id and
//   resource-id locators therefore CANNOT reach the login form.
// - All working locators are CSS selectors inside the WEBVIEW context
//   (switch via browser.getContexts()/switchContext('WEBVIEW_com.family.homeserver')).
//   Session creation needs a chromedriver matching the device WebView - see wdio.conf.cjs.
//
// CREDENTIALS: never hardcoded, never logged. Resolution order:
//   1. env HOMESERVER_ADMIN_USER / HOMESERVER_ADMIN_PASS
//   2. gitignored home-server/data/DEMO-USERS.txt (admin line; token after username)
//
// RUN: npx wdio run tests/android-functional/wdio.conf.cjs
// NOTE: @wdio/cli + @wdio/mocha-framework are not yet in root package.json;
// install (`npm i -D @wdio/cli @wdio/mocha-framework`) or run via an npx-cached CLI.
const fs = require('fs');
const path = require('path');

function adminCreds() {
  if (process.env.HOMESERVER_ADMIN_USER && process.env.HOMESERVER_ADMIN_PASS) {
    return { user: process.env.HOMESERVER_ADMIN_USER, pass: process.env.HOMESERVER_ADMIN_PASS };
  }
  const file = path.resolve(__dirname, '../../home-server/data/DEMO-USERS.txt');
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!/admin/i.test(line)) continue;
    const toks = line.replace(/[:=]/g, ' ').split(/\s+/).filter(Boolean);
    const ui = toks.findIndex((t) => /^admin/i.test(t));
    const pass = toks.slice(ui + 1).find((t) => t.length > 1 && /^[A-Za-z0-9!@#$%^&*]+$/.test(t));
    if (ui >= 0 && pass) return { user: toks[ui], pass };
  }
  throw new Error('admin credentials not found (env or DEMO-USERS.txt)');
}

async function switchToWebView() {
  const ctxs = await browser.getContexts();
  const wv = ctxs.find((c) => c.includes('WEBVIEW'));
  if (!wv) throw new Error(`no WEBVIEW context (got: ${ctxs.join(', ')})`);
  await browser.switchContext(wv);
  await browser.pause(1500);
}

async function clickNavByText(text) {
  const ok = await browser.execute((txt) => {
    const el = [...document.querySelectorAll('button,a')]
      .find((e) => (e.innerText || '').trim() === txt && e.offsetParent !== null);
    if (el) { el.click(); return true; }
    return false;
  }, text);
  expect(ok).toBe(true);
  await browser.pause(2500);
}

describe('Home Server Android app', () => {
  before(async () => { await switchToWebView(); });

  it('launches to the login screen when logged out', async () => {
    if (await browser.execute(() => !document.querySelector('#username'))) {
      await clickNavByText('Logout'); // noReset=true may persist a prior session
    }
    expect(await browser.getUrl()).toContain('/login.html');
    await expect($('#username')).toBeDisplayed();
    await expect($('#password')).toBeDisplayed();
    await expect($('#submitBtn')).toBeDisplayed();
    await browser.saveScreenshot('evidence/spec-01-login.png');
  });

  it('logs in as admin and lands on the portal home', async () => {
    const { user, pass } = adminCreds();
    await $('#username').setValue(user);
    await $('#password').setValue(pass);
    await $('#submitBtn').click();
    await browser.pause(4000);
    expect(await browser.getUrl()).not.toContain('/login.html');
    const body = await browser.execute(() => document.body.innerText);
    expect(body).toContain('Logout');
    expect(body).toContain('Overview');
    await browser.saveScreenshot('evidence/spec-02-portal.png');
  });

  it('navigates Files and Notepad, then logs out', async () => {
    await clickNavByText('Files');
    let body = await browser.execute(() => document.body.innerText);
    expect(body).toContain('New folder');
    await browser.saveScreenshot('evidence/spec-03-files.png');

    await clickNavByText('Notepad');
    body = await browser.execute(() => document.body.innerText);
    expect(body).toContain('Notepad');
    await browser.saveScreenshot('evidence/spec-04-notepad.png');

    await clickNavByText('Logout');
    expect(await browser.getUrl()).toContain('/login.html');
    await expect($('#username')).toBeDisplayed();
  });
});
