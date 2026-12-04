/**
 * Redaction + dashboard metadata helpers.
 *
 * Dashboard compatibility (dashboard/phase3/src/playwright-reporter.js):
 * ASSUMPTION: the reporter reads `test.info().annotations` and/or a JSON attachment named
 * `dashboard-metadata`. Both are written by recordCase(); rename ANNOTATION keys below if the reporter
 * expects different names.
 */
import { test, type APIResponse } from '@playwright/test';

export const ANNOTATION = {
  caseId: 'case-id',
  inputFields: 'input-fields',
  expected: 'expected-message',
  observed: 'observed-message',
  error: 'error',
  recovery: 'recovery-action',
} as const;

const SECRET_KEY = /(pass(word)?|pwd|token|authorization|secret|api[-_]?key|cookie|otp|phone|mobile|contact)/i;

export function maskEmail(email: string): string {
  const [user, domain] = email.split('@');
  if (!domain) return '***';
  return `${user.slice(0, 1)}***@${domain}`;
}

/** Fully hides a value (used for phones, passwords, tokens). */
export const maskSecret = (_v?: string): string => '***';

/** Deep-copies a JSON-like value with secret-looking keys masked and JWT-looking strings hidden. */
export function redact<T>(value: T): T {
  const walk = (v: unknown, key = ''): unknown => {
    if (SECRET_KEY.test(key)) return '***';
    if (typeof v === 'string') {
      if (/^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v)) return '***jwt***';
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return maskEmail(v);
      return v;
    }
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => walk(x));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, k)]));
    }
    return v;
  };
  return walk(value) as T;
}

export interface CaseMeta {
  caseId: string;
  inputFields?: Record<string, string | number | boolean>;
  expected?: string;
  observed?: string;
  error?: string;
  recovery?: string;
}

/** Adds dashboard-compatible annotations + a JSON attachment. All values pass through redact(). */
export async function recordCase(meta: CaseMeta): Promise<void> {
  const info = test.info();
  const safe = redact(meta);
  const add = (type: string, description?: string) => {
    if (description !== undefined && description !== '') info.annotations.push({ type, description });
  };
  add(ANNOTATION.caseId, safe.caseId);
  if (safe.inputFields) add(ANNOTATION.inputFields, JSON.stringify(safe.inputFields));
  add(ANNOTATION.expected, safe.expected);
  add(ANNOTATION.observed, safe.observed);
  add(ANNOTATION.error, safe.error);
  add(ANNOTATION.recovery, safe.recovery);
  await info.attach(`dashboard-metadata-${safe.caseId}`, {
    body: JSON.stringify({ ...safe, title: info.title, runAt: new Date().toISOString() }, null, 2),
    contentType: 'application/json',
  });
}

/** Short, secret-free description of an API response for assertions and failure attachments. */
export async function describeResponse(res: APIResponse, label: string): Promise<string> {
  let body: unknown;
  try { body = await res.json(); } catch { body = (await res.text().catch(() => '')).slice(0, 500); }
  const url = new URL(res.url());
  return JSON.stringify(redact({ label, status: res.status(), path: url.pathname, body }), null, 2).slice(0, 4000);
}

/** Extracts a server error message such as {"error":{"message":"..."}} for "observed" metadata. */
export async function serverMessage(
  res: Pick<APIResponse, 'json' | 'status' | 'statusText'>,
): Promise<string> {
  try {
    const j = (await res.json()) as Record<string, any>;
    return String(j?.error?.message ?? j?.message ?? res.statusText());
  } catch {
    return `${res.status()} ${res.statusText()}`;
  }
}
