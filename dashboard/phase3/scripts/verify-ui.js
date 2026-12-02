#!/usr/bin/env node
'use strict';
/**
 * Headless UI checks for the phase-3 dashboard, one screen at a time.
 * Prints one short line per check so results are easy to paste back.
 *
 *   node dashboard/phase3/scripts/verify-ui.js <screen> [options]
 *
 *   screens: overview | runner | monitor | results | phone | all
 *   --base <url>       dashboard address (default http://127.0.0.1:3000)
 *   --run              monitor only: start a real run and follow it to the end
 *   --project <id>     project to use with --run (default: "sandbox" if it exists)
 *   --headed           show the browser window
 *
 * The dashboard must already be running (npm run dashboard). Read-only except
 * --run, which starts exactly one run. Exit code 1 if any check FAILs.
 */
let pw;
try { pw = require('@playwright/test'); } catch { pw = require('playwright'); }
const { chromium, devices } = pw;

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const WITH_VALUE = new Set(['--base', '--project']);
let SCREEN = 'all';
for (let i = 0; i < argv.length; i++) {
  if (WITH_VALUE.has(argv[i])) { i++; continue; }
  if (!argv[i].startsWith('--')) { SCREEN = argv[i].toLowerCase(); break; }
}
const BASE = (opt('base', 'http://127.0.0.1:3000')).replace(/\/$/, '');

const results = [];
function line(status, name, note = '') {
  results.push({ status, name });
  console.log(`${status.padEnd(4)}  ${name}${note ? ` — ${note}` : ''}`);
}
/** Run one check. Return false to fail, a string to pass with a note, or { warn } to warn. */
async function check(name, fn) {
  try {
    const r = await fn();
    if (r === false) line('FAIL', name);
    else if (r && typeof r === 'object' && r.warn) line('WARN', name, r.warn);
    else line('PASS', name, typeof r === 'string' ? r : '');
  } catch (err) {
    line('FAIL', name, String(err.message || err).split('\n')[0].slice(0, 160));
  }
}
const text = async (page, sel) => ((await page.textContent(sel)) || '').trim();

async function open(page, hash) {
  await page.goto(`${BASE}/#${hash}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
}

// ------------------------------------------------------------------ overview
async function overview(page) {
  console.log('\n# Overview');
  await open(page, 'overview');
  await check('header logo and wordmark', async () => (await page.isVisible('.mark')) && (await text(page, '.brand-text strong')).includes('Automation'));
  await check('header clock and date', async () => ((await text(page, '#hdr-time')).length > 0 && (await text(page, '#hdr-date')).length > 0) || false);
  await check('four tabs', async () => (await page.locator('.tabs a').count()) === 4 || false);
  await check('status pills filled', async () => {
    await page.waitForFunction(() => document.querySelector('#pill-branch .pill-v').textContent !== '…', null, { timeout: 20000 });
    const v = await text(page, '#pill-branch .pill-v');
    return v === 'n/a' ? { warn: 'status route not mounted (system-status.js)' } : `branch ${v}`;
  });
  await check('greeting headline', async () => /^Good (morning|afternoon|evening)\.$/.test(await text(page, '#ov-greeting')) || false);
  await check('focus panel tool filter', async () => (await page.locator('#ov-tool label').count()) >= 2 || false);
  await check('four outcome cards with numbers', async () => {
    const vals = await Promise.all(['#o-total', '#o-pass', '#o-fail', '#o-review'].map((s) => text(page, s)));
    return vals.every((v) => /^\d+$/.test(v)) ? vals.join(' / ') : false;
  });
  await check('period filter updates view', async () => {
    await page.selectOption('#ov-period', '0');
    await page.waitForTimeout(900);
    return /case/.test(await text(page, '#ov-in-view')) ? await text(page, '#ov-in-view') : false;
  });
  await check('runs and concerns panels render', async () => (await page.locator('#ov-runs li').count()) > 0 && (await page.locator('#ov-concerns li').count()) > 0);
  await check('recently integrated list', async () => `${await page.locator('#ov-recent li').count()} item(s)`);
  await check('start automation opens runner', async () => {
    await page.focus('#launch-slide');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(800);
    const h = await page.evaluate(() => location.hash);
    return ['#configure', '#monitor'].includes(h) ? h : false;
  });
}

// ------------------------------------------------------------------ runner
async function runner(page) {
  console.log('\n# Runner');
  await open(page, 'configure');
  await check('project and suite selectors', async () => (await page.locator('#sel-project option').count()) > 0 && (await page.locator('#sel-suite option').count()) > 0);
  await check('engine cards with one selected', async () => {
    const n = await page.locator('.engine').count();
    const sel = await page.locator('.engine input:checked').count();
    return n >= 1 && sel === 1 ? `${n} engines` : false;
  });
  await check('estimate shows a duration', async () => {
    await page.waitForFunction(() => /\d+:\d{2}/.test(document.querySelector('#eta-value').textContent), null, { timeout: 8000 });
    return await text(page, '#eta-value');
  });
  await check('estimate summary rows', async () => (await page.locator('#run-summary dd').count()) === 4 || false);
  await check('historical breakdown pie', async () => (await page.locator('#pie circle').count()) >= 1 && (await page.locator('#pie-legend li').count()) === 3);
  await check('pie mode toggle', async () => {
    await page.click('label:has(input[name="pie-mode"][value="all"])');
    await page.waitForTimeout(700);
    const note = await text(page, '#pie-note');
    await page.click('label:has(input[name="pie-mode"][value="latest"])');
    return note.length > 0 ? note.slice(0, 60) : false;
  });
  const hasCases = (await page.locator('#sel-cases .case-row').count()) > 0;
  if (hasCases) {
    await check('clear all disables Run', async () => {
      await page.click('#btn-toggle-cases');
      await page.waitForTimeout(400);
      const disabled = await page.isDisabled('#btn-run');
      await page.click('#btn-toggle-cases');
      await page.waitForTimeout(400);
      return disabled && !(await page.isDisabled('#btn-run')) ? 'Run re-enabled after select all' : false;
    });
    await check('case filter box', async () => {
      await page.fill('#case-search', 'zzzz-no-match');
      await page.waitForTimeout(300);
      const t = await text(page, '#case-count');
      await page.fill('#case-search', '');
      return t.includes('hidden') ? t : false;
    });
  } else {
    line('WARN', 'case checks skipped', 'selected suite lists no cases');
  }
  await check('credential line', async () => {
    await page.waitForTimeout(800);
    const t = await text(page, '#cred-status');
    return t ? (t.startsWith('Credential not loaded') ? { warn: t.slice(0, 90) } : t.slice(0, 70)) : false;
  });
  await check('last runs of this selection', async () => `${await page.locator('#sel-recent li').count()} row(s)`);
}

// ------------------------------------------------------------------ monitor
async function monitor(page) {
  console.log('\n# Live Monitor');
  await open(page, 'monitor');
  await check('header and state badge', async () => `${await text(page, '#mon-state')} · ${(await text(page, '#mon-title')).slice(0, 50)}`);
  await check('progress bar and four stat cards', async () => (await page.isVisible('#mon-track')) && (await page.locator('.mon-stats .outcome').count()) === 4);
  await check('console filter tabs', async () => (await page.locator('#log-filter input').count()) === 4 || false);
  await check('issues panel', async () => (await page.isVisible('#mon-issues')) || false);

  if (!flag('run')) { line('WARN', 'live run not tested', 'add --run to start one run and follow it'); return; }

  await open(page, 'configure');
  const wanted = opt('project', null);
  const projects = await page.$$eval('#sel-project option', (o) => o.map((x) => x.value));
  const proj = wanted || (projects.includes('sandbox') ? 'sandbox' : null);
  if (!proj || !projects.includes(proj)) { line('WARN', 'live run skipped', 'no "sandbox" project; pass --project <id> to choose one'); return; }
  await page.selectOption('#sel-project', proj);
  await page.waitForTimeout(1200);
  if (await page.isDisabled('#btn-run')) { line('FAIL', 'Run button enabled', await text(page, '#run-error')); return; }
  await page.click('#btn-run');
  await check('run opens Live Monitor', async () => { await page.waitForFunction(() => location.hash === '#monitor', null, { timeout: 8000 }); return true; });
  await check('state shows Running', async () => { await page.waitForFunction(() => /Running|Passed|Failed/.test(document.querySelector('#mon-state').textContent), null, { timeout: 10000 }); return await text(page, '#mon-state'); });
  await check('console streams lines', async () => { await page.waitForFunction(() => document.querySelectorAll('#mon-log .ln').length > 2, null, { timeout: 20000 }); return `${await page.locator('#mon-log .ln').count()} lines so far`; });
  await check('run finishes with result banner', async () => {
    await page.waitForSelector('#mon-finished:not([hidden])', { timeout: 180000 });
    return (await text(page, '#mon-finished h2')) || false;
  });
  await check('banner links (report / results)', async () => `${await page.locator('#mon-finished a').count()} link(s)`);
}

// ------------------------------------------------------------------ results
async function resultsScreen(page) {
  console.log('\n# Results Sheet');
  await open(page, 'results');
  await check('run count badge', async () => (/\d+ runs? recorded/.test(await text(page, '#res-count')) ? await text(page, '#res-count') : false));
  await check('four summary cards', async () => (await page.locator('#screen-results .outcome').count()) === 4 || false);
  const rows = await page.locator('tr.run-row').count();
  await check('run history rows', async () => `${rows} row(s)`);
  if (rows) {
    await check('expand a run shows cases and issues', async () => {
      await page.locator('tr.run-row').first().click();
      await page.waitForSelector('.run-detail h3', { timeout: 8000 });
      const heads = await page.$$eval('.run-detail h3', (h) => h.map((x) => x.textContent.trim().toLowerCase()));
      await page.locator('tr.run-row').first().click();
      return heads.includes('cases') && heads.includes('issues') ? heads.join(', ') : false;
    });
    await check('column sorting', async () => {
      await page.click('.sort[data-sort="actualSec"]');
      await page.waitForTimeout(300);
      return (await page.getAttribute('.sort[data-sort="actualSec"]', 'data-dir')) || false;
    });
    await check('status filter (Failed)', async () => {
      await page.click('label:has(input[name="status"][value="failed"])');
      await page.waitForTimeout(1000);
      const statuses = await page.$$eval('tr.run-row .status-pill', (s) => s.map((x) => x.textContent.trim().toLowerCase()));
      return statuses.every((s) => s === 'failed') ? `${statuses.length} failed run(s)` : false;
    });
    await check('clear filters', async () => {
      await page.click('#res-clear');
      await page.waitForTimeout(1000);
      return (await page.locator('tr.run-row').count()) === rows || false;
    });
  }
  await check('export links download', async () => {
    const out = [];
    for (const id of ['#btn-export-xlsx', '#btn-export-csv']) {
      const href = await page.getAttribute(id, 'href');
      const res = await page.request.get(`${BASE}${href}`);
      out.push(`${href.includes('xlsx') ? 'xlsx' : 'csv'} ${res.status()}`);
      if (!res.ok()) return false;
    }
    return out.join(', ');
  });
}

// ------------------------------------------------------------------ phone
async function phone(browser) {
  console.log('\n# Phone layout (iPhone 13 and iPhone SE)');
  for (const name of ['iPhone 13', 'iPhone SE']) {
    const ctx = await browser.newContext({ ...devices[name] });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    for (const hash of ['overview', 'configure', 'monitor', 'results']) {
      await open(page, hash);
      await check(`${name} ${hash}: fits width, logo, active tab`, async () => {
        const r = await page.evaluate(() => {
          const tabs = document.querySelector('.tabs');
          const act = tabs.querySelector('[aria-current="page"]').getBoundingClientRect();
          const tb = tabs.getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            logo: getComputedStyle(document.querySelector('.mark')).display !== 'none',
            word: getComputedStyle(document.querySelector('.brand-text')).display !== 'none',
            tabVisible: act.left >= tb.left - 2 && act.right <= tb.right + 2,
          };
        });
        const bad = Object.entries({ 'no overflow': !r.overflow, logo: r.logo, wordmark: r.word, 'active tab visible': r.tabVisible }).filter(([, ok]) => !ok).map(([k]) => k);
        return bad.length ? (() => { throw new Error(`problem: ${bad.join(', ')}`); })() : true;
      });
    }
    await check(`${name}: no script errors`, async () => (errors.length ? (() => { throw new Error(errors[0]); })() : true));
    await ctx.close();
  }
}

// ------------------------------------------------------------------ main
(async () => {
  const valid = ['overview', 'runner', 'monitor', 'results', 'phone', 'all'];
  if (!valid.includes(SCREEN)) { console.error(`Unknown screen "${SCREEN}". Use one of: ${valid.join(', ')}`); process.exit(2); }

  try {
    const res = await fetch(`${BASE}/api/config`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.error(`Dashboard not reachable at ${BASE} (${err.message}). Start it with "npm run dashboard" first.`);
    process.exit(2);
  }

  // PW_CHROMIUM_PATH: optional, only if Playwright's own browser isn't installed.
  const browser = await chromium.launch({ headless: !flag('headed'), executablePath: process.env.PW_CHROMIUM_PATH || undefined });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  if (['overview', 'all'].includes(SCREEN)) await overview(page);
  if (['runner', 'all'].includes(SCREEN)) await runner(page);
  if (['monitor', 'all'].includes(SCREEN)) await monitor(page);
  if (['results', 'all'].includes(SCREEN)) await resultsScreen(page);
  if (SCREEN !== 'phone') await check('no script errors on desktop', async () => (pageErrors.length ? (() => { throw new Error(pageErrors[0]); })() : true));
  if (['phone', 'all'].includes(SCREEN)) await phone(browser);

  await browser.close();
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const warn = results.filter((r) => r.status === 'WARN').length;
  console.log(`\nSummary: ${results.length - fail - warn} passed, ${warn} warnings, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
