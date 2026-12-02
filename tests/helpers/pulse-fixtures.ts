/**
 * Playwright fixtures for Pulse Admin functional tests.
 *
 * - pulseSession (worker): logs in once through the real UI login page, captures the API base URL from the
 *   UI's own POST /auth/login call (unless PULSE_API_BASE_URL is set) and keeps the token in memory only.
 * - api: authenticated PulseApi.
 * - storeId / customer: resolved once per worker from staging data (see resolveStore / resolveCustomer).
 * - createdOrders: every order a test creates is registered here and completed afterwards if the test
 *   did not finish it (only test-created records are touched).
 */
import { test as base, expect, request as pwRequest } from '@playwright/test';
import { PULSE, getAdminCredentials, loadCustomers, type CustomerRow } from './pulse-config';
import { PulseApi, decodeJwt } from './pulse-api';
import { LoginPage } from '../web-functional/pages/LoginPage';
import { recordCase } from './pulse-reporting';
import { newContext, type ScenarioContext } from './modules/context';

export interface PulseSession {
  apiBaseUrl: string;
  token: string;
  claims: Record<string, any>;
}

export interface ResolvedCustomer {
  id: string;
  addressId: string;
  /** CSV row label safe for reports. */
  label: string;
  /** SENSITIVE (phone/name from the CSV): only for typing into the UI search box. Never log or report. */
  searchValue: string;
}

type WorkerFixtures = {
  pulseSession: PulseSession;
  storeId: string;
  customer: ResolvedCustomer;
};
type TestFixtures = {
  api: PulseApi;
  anonApi: PulseApi;
  createdOrders: Set<string>;
  /** Fresh scenario context (store from the store-based login, customer from the baseline file). */
  ctx: ScenarioContext;
};

async function withApi<T>(session: PulseSession, fn: (api: PulseApi) => Promise<T>): Promise<T> {
  const ctx = await pwRequest.newContext();
  try { return await fn(new PulseApi(ctx, session.apiBaseUrl, session.token)); }
  finally { await ctx.dispose(); }
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  pulseSession: [
    async ({ browser }, use) => {
      const creds = await getAdminCredentials();
      const page = await browser.newPage();
      const login = new LoginPage(page);
      await login.goto();
      const { response } = await login.loginAndCapture(creds.email, creds.password);
      expect(response.status(), 'UI login (worker setup) must succeed').toBe(200);
      const body = (await response.json()) as { token?: string };
      expect(body.token, 'login response must contain a token').toBeTruthy();
      const apiBaseUrl = PULSE.apiBaseUrl ?? response.url().replace(/\/auth\/login(\?.*)?$/, '');
      await page.close();
      await use({ apiBaseUrl, token: body.token!, claims: decodeJwt(body.token!) });
    },
    { scope: 'worker', timeout: 90_000 },
  ],

  storeId: [
    async ({ pulseSession }, use) => {
      const id = await withApi(pulseSession, async (api) => {
        if (PULSE.storeId) return PULSE.storeId;
        const { storeId, storeScope } = pulseSession.claims;
        if (storeId) return String(storeId);
        if (Array.isArray(storeScope) && storeScope[0] && storeScope[0] !== '*') return String(storeScope[0]);
        // Super admin (storeScope "*"): prefer PULSE_STORE_NAME, then any store with an open shift.
        let stores = await api.json<Array<{ id: string; name?: string }>>(await api.stores(), 'GET /stores');
        if (PULSE.storeName) {
          const wanted = PULSE.storeName.toLowerCase();
          stores = [...stores].sort((a, b) => Number((b.name ?? '').toLowerCase() === wanted) - Number((a.name ?? '').toLowerCase() === wanted));
        }
        for (const s of stores) {
          const res = await api.activeShift(s.id);
          if (res.ok() && (await res.json())?.shift?.status === 'open') return s.id;
        }
        throw new Error('No store with an open shift found. Set PULSE_STORE_ID or open a shift first.');
      });
      await use(id);
    },
    { scope: 'worker' },
  ],

  customer: [
    async ({ pulseSession }, use) => {
      const rows: CustomerRow[] = loadCustomers();
      if (!rows.length) throw new Error(`No customers in ${PULSE.customersCsv}`);
      const resolved = await withApi(pulseSession, async (api) => {
        for (const row of rows) {
          const found = await api.searchCustomers(row.search);
          if (!found.ok()) continue;
          const list = (await found.json()) as Array<{ id: string }>;
          if (!list?.[0]?.id) continue;
          const addr = await api.customerAddresses(list[0].id);
          const addrs = addr.ok() ? ((await addr.json()) as Array<{ id: string }>) : [];
          if (addrs?.[0]?.id) return { id: list[0].id, addressId: addrs[0].id, label: row.label, searchValue: row.search };
        }
        return undefined;
      });
      if (!resolved) throw new Error('No customer in baseline-customers.csv resolved to an active customer with a saved address.');
      await use(resolved);
    },
    { scope: 'worker' },
  ],

  api: async ({ request, pulseSession }, use) => {
    await use(new PulseApi(request, pulseSession.apiBaseUrl, pulseSession.token));
  },

  anonApi: async ({ request, pulseSession }, use) => {
    await use(new PulseApi(request, pulseSession.apiBaseUrl));
  },

  ctx: async ({ api, storeId, customer, createdOrders }, use) => {
    await use(newContext({ api, storeId, customer: { id: customer.id, addressId: customer.addressId, label: customer.label }, created: createdOrders }));
  },

  createdOrders: async ({ api }, use) => {
    const orders = new Set<string>();
    await use(orders);
    let n = 0;
    const owner = (test.info().annotations.find((a) => a.type === 'case-id')?.description ?? 'TEST').split(/\s/)[0];
    for (const id of orders) {
      const actions = await api.completeOrderBestEffort(id);
      if (actions.length) {
        n++;
        await recordCase({
          // Unique per test and order, so the dashboard keeps one row per cleaned-up ticket.
          caseId: `CLEANUP-${owner}-${n}`,
          inputFields: { orderId: id },
          recovery: `Completed test-created order: ${actions.join('; ')}`,
        });
      }
    }
  },
});

export { expect };
