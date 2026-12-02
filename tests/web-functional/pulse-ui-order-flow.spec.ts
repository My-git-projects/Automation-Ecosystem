/**
 * Paid order (Order A) through the Pulse Admin UI, fully unattended.
 * Source: PULSE-UI-Run-Record.md (2026-12-02) + the JMeter ticket flow.
 *
 * The recorded run needed a person at these points; each is now automated and reported:
 *   - "Open your shift" panel (fresh session)   -> choose operating store; never opens a shift
 *   - "Customer store is different"            -> Proceed                     (pulse-ui.ts handler)
 *   - popup window after Submit order           -> closed                      (pulse-ui.ts autoClosePopups)
 *   - "Taffeta labels" screen                   -> Done
 *   - inspection                                -> Inspect cell of the order row (Manage Orders) -> Mark All Inspected
 *                                                  -> Send to Processing
 *   - scan item rejected                        -> "Scan item — ready for dispatch": Items-column tags one after
 *                                                  another; rejected tags are reported and moved to ready via API
 *   - invoice + payment                         -> Manage Orders row action "View/Record Payment Invoice"
 *   - recording payment                         -> Cash, full amount due
 *   - popup window for invoice / receipt        -> closed
 *   - logout confirmation                       -> Logout
 * Screens and controls follow PULSE-UI-MAP.md (recon 2026-12-02).
 * The on-account / no-payment branch (Order B) is intentionally not covered.
 *
 * Settings: PULSE_STORE_NAME (default: the store of the logged-in store-based account).
 */
import { test, expect } from '../helpers/pulse-fixtures';
import { getAdminCredentials, PULSE, RUN_ID } from '../helpers/pulse-config';
import { recordCase } from '../helpers/pulse-reporting';
import type { Garment } from '../helpers/pulse-api';
import { autoClosePopups, autoHandleDialogs, InterventionLog, visibleWithin } from '../helpers/pulse-ui';
import { LoginPage } from './pages/LoginPage';
import { NewOrderPage } from './pages/NewOrderPage';
import { OrderDetailsPage } from './pages/OrderDetailsPage';
import { AppShell } from './pages/AppShell';
import { summarizeScans } from './pages/ScanItemPage';
import { ManageOrdersPage } from './pages/ManageOrdersPage';
import { InspectionPage } from './pages/InspectionPage';

/** Store name: PULSE_STORE_NAME, else the store of the logged-in (store-based) account - resolved in UI-00. */
let STORE_NAME = PULSE.storeName ?? '';
const SERVICE = 'Clean';
const PRODUCT = 'Shirt';
const QTY = 5;

test.describe('Pulse Admin UI - paid order, create to handover (unattended)', () => {
  test.describe.configure({ mode: 'serial' });

  test('UI-ORD-A paid order through the UI', async ({ page, context, api, storeId, customer, createdOrders }) => {
    test.setTimeout(300_000);
    const log = new InterventionLog();
    autoClosePopups(context, log);
    await autoHandleDialogs(page, log);
    let orderId = '';
    let orderNumber = '';
    let garments: Garment[] = [];

    await test.step('UI-00 Preconditions: store exists and has an open shift', async () => {
      // The order must be created in the login's own store (a store manager cannot order for another store).
      const stores = await api.json<Array<{ id: string; name?: string }>>(await api.stores(), 'GET /stores');
      const store = STORE_NAME
        ? stores.find((s) => (s.name ?? '').toLowerCase() === STORE_NAME.toLowerCase())
        : stores.find((s) => s.id === storeId);
      expect(store, `store "${STORE_NAME || storeId}" exists`).toBeTruthy();
      STORE_NAME = store!.name ?? STORE_NAME;
      const shift = await api.json<{ shift: { status?: string } | null }>(await api.activeShift(store!.id), 'GET /shifts/active');
      test.skip(shift.shift?.status !== 'open', `No open shift at ${STORE_NAME}. Open one first (this test does not open shifts).`);
    });

    await test.step('UI-01 Log in', async () => {
      const creds = await getAdminCredentials();
      const login = new LoginPage(page);
      await login.goto();
      const { response } = await login.loginAndCapture(creds.email, creds.password);
      expect(response.status()).toBe(200);
      await login.expectLoggedIn();
    });

    await test.step(`UI-02 Create order: ${SERVICE}, ${PRODUCT} x ${QTY}`, async () => {
      const form = new NewOrderPage(page);
      await form.goto(STORE_NAME, log); // "Open your shift" panel -> choose operating store (auto)
      await form.selectCustomer(customer.searchValue); // cross-store dialog -> Proceed (auto)
      await form.selectService(SERVICE);
      await form.addProduct(PRODUCT, QTY);
      const res = await form.submit();
      const body = (await res.json().catch(() => ({}))) as { message?: string; order?: { id: string; orderNumber: string }; garments?: Garment[] };
      expect(res.status(), `POST /orders: ${body.message ?? ''}`).toBe(200);
      orderId = body.order!.id;
      orderNumber = body.order!.orderNumber;
      garments = body.garments ?? [];
      createdOrders.add(orderId);

      // After submit: popup window (auto-closed) and the Taffeta labels screen -> Done.
      const taffeta = page.getByRole('dialog').filter({ hasText: 'Taffeta labels' });
      if (await visibleWithin(taffeta, 15_000)) {
        log.add('Taffeta labels screen', 'Done');
        await taffeta.getByRole('button', { name: 'Done', exact: true }).click();
        await expect(taffeta).toBeHidden();
      }
      await recordCase({
        caseId: 'UI-02',
        inputFields: { store: STORE_NAME, customer: customer.label, service: SERVICE, item: PRODUCT, quantity: QTY, runId: RUN_ID },
        expected: 'Order created successfully with one tag per unit',
        observed: `${body.message}; ${orderNumber}; ${garments.length} tags`,
        recovery: `Automated interventions: ${log.summary()}`,
      });
      expect(body.message).toContain('Order created successfully');
      expect(garments).toHaveLength(QTY);
    });

    const details = new OrderDetailsPage(page);
    const board = new ManageOrdersPage(page);

    await test.step('UI-03 Inspection: Inspect column of the order row -> Mark All Inspected -> Send to Processing', async () => {
      // "Click the inspection column for the first item": the Inspect cell of this order's row on Manage Orders
      // opens /dashboard/orders/inspection?scan=<first item>.
      let viaBoard = false;
      try {
        if (await board.goto()) { await board.openInspection(orderNumber); viaBoard = true; }
      } catch { /* fall through to the direct route */ }
      if (!viaBoard) {
        // Same screen the Inspect cell opens (PULSE-UI-MAP.md): /dashboard/orders/inspection?scan=<first item>.
        log.add('Inspect cell not reachable on Manage Orders', 'opened inspection for the first item directly');
        await new InspectionPage(page).gotoForGarment(garments[0].id);
      }
      const inspection = new InspectionPage(page);
      const marked = await inspection.markAllInspected();
      await inspection.sendToProcessing();
      await expect.poll(async () => (await api.listGarments(orderId)).map((g) => g.status).join(','), {
        timeout: 30_000, message: 'garments after Send to Processing',
      }).not.toMatch(/received|in_inspection/);
      await recordCase({
        caseId: 'UI-03',
        inputFields: { action: 'Inspect column -> Mark All Inspected -> Send to Processing', itemsMarked: marked },
        expected: 'All items inspected and moved to processing',
        observed: `Mark All Inspected (${marked}); sent to processing`,
      });
    });

    await test.step('UI-04 Scan item - ready for dispatch: Items-column tags, one after another', async () => {
      await details.goto(orderId, orderNumber);
      const tags = await details.itemTags(); // on-screen Items-column order
      expect([...tags].sort(), 'Items column lists every tag of the order').toEqual(garments.map((g) => g.garmentTagNumber).sort());
      const results = await details.scanReadyForDispatch(tags);
      const rejected = results.filter((r) => !r.accepted);
      // Recovery for rejected tags: the same ready transition through the API, so the order can still be paid
      // and handed over. The rejection itself stays in the report.
      for (const r of rejected) {
        const g = garments.find((x) => x.garmentTagNumber === r.tag);
        if (g) await api.expectStatus(await api.fastTrackReady(g.id, g.garmentTagNumber), 200, `fast-track-ready ${r.tag} (fallback)`);
      }
      const statuses = (await api.listGarments(orderId)).map((g) => g.status);
      await recordCase({
        caseId: 'UI-04',
        inputFields: { modal: 'Scan item — ready for dispatch', tags: tags.join(', ') },
        expected: 'Each Items-column tag is accepted and marked ready',
        observed: summarizeScans(results),
        error: rejected.length ? `${rejected.length} of ${results.length} scans rejected` : undefined,
        recovery: rejected.length ? `Rejected tags moved to ready through the API: ${rejected.map((r) => r.tag).join(', ')}` : undefined,
      });
      expect(statuses.every((s) => s === 'ready'), `garment statuses: ${statuses.join(', ')}`).toBe(true);
      expect.soft(rejected, 'scans rejected by the app').toEqual([]);
    });

    await test.step('UI-05 Invoice and full cash payment (Manage Orders row action)', async () => {
      expect(await board.goto(), 'Manage Orders board loads').toBe(true);
      const dialog = await board.openPaymentDialog(orderNumber);
      const generated = await details.generateInvoiceIfOffered(dialog); // invoice popup -> closed (auto)
      const due = await api.balanceDue(orderId);
      expect(due, 'amount due before payment').toBeGreaterThan(0);
      await details.recordCashPayment(due, dialog); // receipt popup -> closed (auto)
      await expect.poll(() => api.balanceDue(orderId), { timeout: 30_000, message: 'balance due after cash payment' }).toBeLessThan(0.01);
      await recordCase({
        caseId: 'UI-05',
        inputFields: { paymentMode: 'Cash', amount: due },
        expected: 'Invoice generated; full amount recorded in cash; balance due 0',
        observed: `invoice ${generated ? 'generated in UI' : 'already present'}; paid ${due}; due now 0`,
        recovery: `Automated interventions so far: ${log.summary()}`,
      });
      await page.keyboard.press('Escape');
      await details.goto(orderId, orderNumber);
    });

    await test.step('UI-06 Handover: customer collects from store', async () => {
      await details.handoverToCustomer();
      await expect
        .poll(async () => {
          const o = await api.json<any>(await api.order(orderId), 'GET /orders/{id}');
          return String(o?.order?.status ?? o?.status ?? '');
        }, { timeout: 30_000, message: 'order status after handover' })
        .toMatch(/deliver/i);
      createdOrders.delete(orderId);
      await recordCase({ caseId: 'UI-06', inputFields: { collector: 'The customer (self)' }, expected: 'Order reaches Delivered', observed: 'Delivered' });
    });

    await test.step('UI-07 Logout', async () => {
      await new AppShell(page).logout(log);
      await recordCase({
        caseId: 'UI-07',
        expected: 'Back on /auth/jwt/login',
        observed: 'Logged out',
        recovery: `All automated interventions: ${log.summary()}`,
      });
    });
  });
});
