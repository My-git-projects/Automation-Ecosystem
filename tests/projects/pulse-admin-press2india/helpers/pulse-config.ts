/**
 * Pulse Admin (press2india staging) runtime configuration.
 *
 * Nothing secret lives in this file. Credentials and customer data are read at run time from:
 *   1. PULSE_ADMIN_EMAIL / PULSE_ADMIN_PASSWORD environment variables, or
 *   2. the repository's existing project-info helper (see loadFromProjectInfoHelper), or
 *   3. projects/pulse-admin-press2india/project-info.csv (tolerant CSV fallback).
 * Customer search values come from projects/pulse-admin-press2india/test-data/private/baseline-customers.csv.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPO_ROOT = process.env.PULSE_REPO_ROOT ?? process.cwd();
export const PROJECT_DIR = path.join(REPO_ROOT, 'projects', 'pulse-admin-press2india');
const PROJECT_INFO_CSV = process.env.PULSE_PROJECT_INFO_CSV ?? path.join(PROJECT_DIR, 'project-info.csv');

/**
 * Reads project-info.csv into a key -> value map. Supports the repository layout
 * `Category,Key,Value,Notes,Last Updated` (e.g. link/auth_login_url, credential/auth_email) as well as plain
 * `key,value` rows. Values are only kept in memory; nothing here is logged.
 */
function readProjectInfo(): Record<string, string> {
  if (!fs.existsSync(PROJECT_INFO_CSV)) return {};
  const rows = parseCsv(fs.readFileSync(PROJECT_INFO_CSV, 'utf8'));
  if (!rows.length) return {};
  const header = rows[0].map((h) => h.toLowerCase());
  const keyCol = header.indexOf('key');
  const valueCol = header.indexOf('value');
  const out: Record<string, string> = {};
  if (keyCol >= 0 && valueCol >= 0) {
    for (const r of rows.slice(1)) if (r[keyCol] && r[valueCol]) out[r[keyCol].toLowerCase()] = r[valueCol];
  } else {
    for (const r of rows) if (r.length >= 2 && r[0] && r[1]) out[r[0].toLowerCase()] = r[1];
  }
  return out;
}
const INFO = readProjectInfo();

/** Resolves a path from project-info: absolute, else relative to the project folder, else to the repo root. */
const fromRepo = (p?: string): string | undefined => {
  if (!p) return undefined;
  if (path.isAbsolute(p)) return p;
  const inProject = path.join(PROJECT_DIR, p);
  const inRepo = path.join(REPO_ROOT, p);
  return fs.existsSync(inProject) || !fs.existsSync(inRepo) ? inProject : inRepo;
};

export const PULSE = {
  loginUrl: process.env.PULSE_LOGIN_URL ?? INFO.auth_login_url ?? 'http://staging-pulse-admin.press2india.com:3031/auth/jwt/login',
  /**
   * Optional. When unset, the API base URL is discovered from the UI's own login request
   * (on press2india staging that is http://staging-pulse-api.press2india.com:3040 - a separate host).
   */
  apiBaseUrl: (process.env.PULSE_API_BASE_URL ?? (INFO.api_base_url || undefined))?.replace(/\/+$/, ''),
  /**
   * Optional. When unset: the store from the login token (employees), else the first store whose name matches
   * PULSE_STORE_NAME, else the first store with an open shift. Super admins have storeScope "*" (no store).
   */
  storeId: process.env.PULSE_STORE_ID,
  storeName: process.env.PULSE_STORE_NAME,
  /**
   * Service / item for test tickets. Defaults are "Clean" / "Shirt" on press2india staging
   * (taken from a real ticket in staging_new_com.har; the old JMeter-host ids do not exist there).
   */
  serviceId: process.env.PULSE_SERVICE_ID ?? '861376c0-fc30-4bec-9e69-6e276c6de880',
  itemId: process.env.PULSE_ITEM_ID ?? '87579074-df48-44b4-a625-ce2c4652cbfe',
  unitInstructions: process.env.PULSE_UNIT_INSTRUCTIONS ?? 'Hanging',
  deliveryDays: Number(process.env.PULSE_DELIVERY_DAYS ?? '2'),
  /** Shift close/open changes real store state; it only runs when explicitly enabled. */
  shiftTestsEnabled: /^(1|true|yes)$/i.test(process.env.PULSE_ENABLE_SHIFT_TESTS ?? ''),
  shiftRemarks: 'ok',
  customersCsv:
    process.env.PULSE_CUSTOMERS_CSV ??
    fromRepo(INFO.local_customer_file) ??
    path.join(PROJECT_DIR, 'test-data', 'private', 'baseline-customers.csv'),
  projectInfoCsv: PROJECT_INFO_CSV,
} as const;

export const UI_ORIGIN = new URL(PULSE.loginUrl).origin;

/** Unique, sortable id for this run; used in remarks so test-created records can be traced. */
export const RUN_ID = process.env.PULSE_RUN_ID ?? (() => {
  // Guide section 1: unique run data named AT_<date>_<run>.
  const d = new Date().toISOString().replace(/[-:T.Z]/g, '');
  return `AT_${d.slice(0, 8)}_${d.slice(8, 14)}`;
})();

export interface Credentials {
  email: string;
  password: string;
  source: 'env' | 'project-info-helper' | 'project-info-csv';
}

// ---------------------------------------------------------------- CSV ----

/** Minimal RFC-4180 CSV parser (quoted fields, escaped quotes, CRLF, BOM). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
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

function readCsvRecords(file: string): Record<string, string>[] {
  const [header, ...rows] = parseCsv(fs.readFileSync(file, 'utf8'));
  if (!header) return [];
  const keys = header.map((h) => h.toLowerCase());
  return rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? ''])));
}

// -------------------------------------------------------- credentials ----

const EMAIL_KEY = /^(pulse[_ ]?admin[_ ]?|auth[_ ]?)?(email|e-mail|username|user|login|login[_ ]?email|admin[_ ]?email)$/i;
const PASS_KEY = /^(pulse[_ ]?admin[_ ]?|auth[_ ]?)?(password|pass|pwd|admin[_ ]?password)$/i;

function pickCredentials(rec: Record<string, unknown>): { email?: string; password?: string } {
  let email: string | undefined;
  let password: string | undefined;
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== 'string' || !v) continue;
    if (!email && EMAIL_KEY.test(k.trim())) email = v;
    if (!password && PASS_KEY.test(k.trim())) password = v;
  }
  return { email, password };
}

/**
 * ASSUMPTION: the repository's project-info helper exports one of the functions below and returns either a
 * flat record or an object with a `credentials` / `auth` record. Point PULSE_PROJECT_INFO_HELPER at the
 * helper file, or adjust the candidate names here once to match the real helper.
 */
async function loadFromProjectInfoHelper(): Promise<Credentials | undefined> {
  const candidates = [
    process.env.PULSE_PROJECT_INFO_HELPER,
    path.join(REPO_ROOT, 'tests', 'helpers', 'project-info.ts'),
    path.join(REPO_ROOT, 'tests', 'helpers', 'project-info.js'),
  ].filter((p): p is string => !!p && fs.existsSync(p));
  for (const file of candidates) {
    try {
      const mod: Record<string, unknown> = await import(pathToFileURL(file).href);
      for (const name of ['getProjectInfo', 'readProjectInfo', 'loadProjectInfo', 'getCredentials', 'default']) {
        const fn = mod[name];
        if (typeof fn !== 'function') continue;
        const info = await (fn as (p: string) => unknown)('pulse-admin-press2india');
        if (!info || typeof info !== 'object') continue;
        const obj = info as Record<string, unknown>;
        const nested = (obj.credentials ?? obj.auth ?? obj) as Record<string, unknown>;
        const { email, password } = pickCredentials(nested);
        if (email && password) return { email, password, source: 'project-info-helper' };
      }
    } catch {
      // fall through to the CSV fallback; never log the helper's output
    }
  }
  return undefined;
}

/** Uses Category/Key/Value rows (auth_email, auth_password), `key,value` rows, or email/password columns. */
function loadFromProjectInfoCsv(): Credentials | undefined {
  if (!fs.existsSync(PULSE.projectInfoCsv)) return undefined;
  let { email, password } = pickCredentials(INFO);
  if (!(email && password)) {
    for (const rec of readCsvRecords(PULSE.projectInfoCsv)) {
      ({ email, password } = pickCredentials(rec));
      if (email && password) break;
    }
  }
  return email && password ? { email, password, source: 'project-info-csv' } : undefined;
}

let cachedCreds: Credentials | undefined;
export async function getAdminCredentials(): Promise<Credentials> {
  if (cachedCreds) return cachedCreds;
  const { PULSE_ADMIN_EMAIL: email, PULSE_ADMIN_PASSWORD: password } = process.env;
  cachedCreds =
    email && password
      ? { email, password, source: 'env' }
      : (await loadFromProjectInfoHelper()) ?? loadFromProjectInfoCsv();
  if (!cachedCreds) {
    throw new Error(
      'Pulse Admin credentials not found. Set PULSE_ADMIN_EMAIL / PULSE_ADMIN_PASSWORD, or provide ' +
        'projects/pulse-admin-press2india/project-info.csv (or PULSE_PROJECT_INFO_HELPER).',
    );
  }
  return cachedCreds;
}

// ----------------------------------------------------------- customers ----

export interface CustomerRow {
  /** Row number in the CSV (1 = first data row). Safe to report. */
  row: number;
  /** Search value (phone preferred). SENSITIVE: never log or attach. */
  search: string;
  /** Display label safe for reports ("customers.csv row N"); names and phones are never reported. */
  label: string;
}

/**
 * ASSUMPTION: baseline-customers.csv has a header row. The search value is taken from the first matching
 * column among phone/mobile/contact/search/customer_search/name. Reports only show the row number.
 */
export function loadCustomers(): CustomerRow[] {
  if (!fs.existsSync(PULSE.customersCsv)) return [];
  const records = readCsvRecords(PULSE.customersCsv);
  const searchKeys = ['phone', 'mobile', 'phone_number', 'mobile_number', 'contact', 'customer_search', 'search', 'name', 'customer_name'];
  return records
    .map((rec, i) => {
      const search = searchKeys.map((k) => rec[k]).find((v) => v) ?? Object.values(rec).find((v) => v) ?? '';
      return { row: i + 1, search, label: `baseline-customers.csv row ${i + 1}` };
    })
    .filter((c) => c.search);
}
