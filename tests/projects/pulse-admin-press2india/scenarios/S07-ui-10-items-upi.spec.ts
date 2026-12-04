/**
 * Scenario S07 (simple end-to-end): one customer, 10 items, inspection, processing, UPI payment, handover, logout.
 *
 *   UI : log in -> Create Order (Clean / Shirt x 10, popup + Taffeta handled) -> order page check -> log out
 *   API: inspection -> processing to ready -> invoice -> UPI payment (full) -> handover   (same modules as S01-S06)
 *
 * The middle steps use the modules because their UI screens are still being confirmed in UI-ORD-A; each step is
 * still its own dashboard case "S07:<case>". Store = the logged-in store-based account; customer = baseline row.
 */
import { test, expect } from '../helpers/pulse-fixtures';
import { getAdminCredentials, PULSE, UI_ORIGIN } from '../helpers/pulse-config';
import type { Garment } from '../helpers/pulse-api';
import { autoClosePopups, autoHandleDialogs, InterventionLog, visibleWithin } from '../helpers/pulse-ui';
import { ensureShiftOpen, generateInvoice, handover, inspect, pay, processToReady, record, saveContext } from '../helpers/modules';
import { LoginPage } from '../web-functional/pages/LoginPage';
import { NewOrderPage } from '../web-functional/pages/NewOrderPage';
import { AppShell } from '../web-functional/pages/AppShell';

const QTY = 10;
const SERVICE = 'Clean';
const PRODUCT = 'Shirt';

test('S07 One customer, 10 items: inspect, process, pay by UPI, hand over, log out', async ({ page, context, ctx, customer }) => {
  test.setTimeout(300_000);
  ctx.scenarioId = 'S07';
  const log = new InterventionLog();
  autoClosePopups(context, log);
  await autoHandleDialogs(page, log);

  try {
    await test.step('S07-00 Store shift is open', async () => {
      await ensureShiftOpen(ctx);
    });

    await test.step('S07-01 Log in (UI)', async () => {
      const creds = await getAdminCredentials();
      const login = new LoginPage(page);
      await login.goto();
      const { response } = await login.loginAndCapture(creds.email, creds.password);
      expect(response.status(), 'login').toBe(200);
      await login.expectLoggedIn();
      await record(ctx, { caseId: 'LOGIN', expected: 'Logged in to the dashboard', observed: `HTTP ${response.status()}` });
    });

    await test.step(`S07-02 Create order: ${SERVICE} / ${PRODUCT} x ${QTY} (UI)`, async () => {
      const stores = await ctx.api.json<Array<{ id: string; name?: string }>>(await ctx.api.stores(), 'GET /stores');
      const storeName = PULSE.storeName ?? stores.find((s) => s.id === ctx.storeId)?.name ?? '';
      const form = new NewOrderPage(page);
      await form.goto(storeName, log);
      await form.selectCustomer(customer.searchValue); // never logged
      await form.selectService(SERVICE);
      await form.addProduct(PRODUCT, QTY);
      const res = await form.submit();
      const body = (await res.json().catch(() => ({}))) as { message?: string; order?: { id: string; orderNumber: string }; garments?: Garment[] };
      expect(res.status(), `POST /orders: ${body.message ?? ''}`).toBe(200);
      ctx.order = { id: body.order!.id, orderNumber: body.order!.orderNumber, garments: body.garments ?? [] };
      ctx.garments = [...(body.garments ?? [])];
      ctx.created.add(ctx.order.id);

      // After submit: print popup (auto-closed) and the Taffeta labels screen -> Done.
      const taffeta = page.getByRole('dialog').filter({ hasText: 'Taffeta labels' });
      if (await visibleWithin(taffeta, 15_000)) {
        log.add('Taffeta labels screen', 'Done');
        await taffeta.getByRole('button', { name: 'Done', exact: true }).click();
        await expect(taffeta).toBeHidden();
      }
      await record(ctx, {
        caseId: 'ORD-001',
        inputFields: { customer: customer.label, service: SERVICE, item: PRODUCT, quantity: QTY },
        expected: `Order created with ${QTY} tags`,
        observed: `${body.message}; ${ctx.order.orderNumber}; ${ctx.garments.length} tags`,
        recovery: `Automated interventions: ${log.summary()}`,
      });
      expect(ctx.garments, 'one tag per item').toHaveLength(QTY);
    });

    await test.step('S07-03 Inspection', async () => { await inspect(ctx); });
    await test.step('S07-04 Processing to ready', async () => { await processToReady(ctx); });

    await test.step('S07-05 Invoice and full payment by UPI', async () => {
      await generateInvoice(ctx);
      const due = await pay(ctx, 'upi', 'full');
      expect(due, 'nothing left to pay').toBeLessThan(0.01);
    });

    await test.step('S07-06 Handover to the customer', async () => { await handover(ctx); });

    await test.step('S07-07 Order page shows the delivered order (UI)', async () => {
      await page.goto(`${UI_ORIGIN}/dashboard/orders/status/${encodeURIComponent(ctx.order!.id)}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText(ctx.order!.orderNumber).first()).toBeVisible({ timeout: 30_000 });
      const detail = await ctx.api.json<any>(await ctx.api.order(ctx.order!.id), 'GET /orders/{id}');
      const status = String(detail?.order?.status ?? detail?.status ?? '');
      await record(ctx, { caseId: 'ORD-STATUS', inputFields: { order: ctx.order!.orderNumber }, expected: 'Order delivered', observed: `status ${status}` });
      expect(status).toMatch(/deliver/i);
    });

    await test.step('S07-08 Log out (UI)', async () => {
      await new AppShell(page).logout(log);
      await record(ctx, { caseId: 'LOGOUT', expected: 'Back on the login page', observed: 'Logged out', recovery: `All automated interventions: ${log.summary()}` });
    });
  } finally {
    saveContext(ctx, 'S07-ui-10-items-upi');
  }
});
