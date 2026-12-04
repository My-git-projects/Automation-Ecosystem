/**
 * Source: Pulse_Order_Lifecycle_GT_Scan.jmx (TC04-TC12) and Pulse_Employee_Ticket_Flow.jmx (T1-T5),
 * converted to a single-user functional test.
 *
 * CRUD coverage supported by the plan:
 *   Create  - ticket (POST /orders), optional sub-order (POST /orders/{id}/split, off by default),
 *             invoice (POST /invoice/generate),
 *             cash payment (POST /orders/{id}/payments), handover record (POST /handover)
 *   Read    - order, garments (Item column), challan, payments, garment lookup by GT id, handover details
 *   Update  - garment status (inspection, processing, fast-track ready), delivery method (PATCH /orders/{id})
 *   Delete  - not exposed by the plan's API surface (no delete endpoint was recorded); see assumptions.
 */
import { test, expect } from '../helpers/pulse-fixtures';
import { RUN_ID, UI_ORIGIN, getAdminCredentials } from '../helpers/pulse-config';
import { LoginPage } from './pages/LoginPage';
import { OrderDetailsPage } from './pages/OrderDetailsPage';
import { ScanItemPage, SCAN_ROUTE, summarizeScans, expectAtLeastOneAccepted } from './pages/ScanItemPage';
import { recordCase, serverMessage } from '../helpers/pulse-reporting';
import { assertNoShiftClosure } from '../helpers/pulse-ui';
import type { CreatedOrder, Garment } from '../helpers/pulse-api';

const QTY = 5;

async function loginUi(page: import('@playwright/test').Page): Promise<void> {
  const creds = await getAdminCredentials();
  const login = new LoginPage(page);
  await login.goto();
  const { response } = await login.loginAndCapture(creds.email, creds.password);
  expect(response.status(), 'UI login').toBe(200);
  await login.expectLoggedIn();
}
/** Split is skipped by default (simpler flow). Set PULSE_SPLIT_COUNT=2 to bring the ORD-03 split step back. */
const SPLIT_COUNT = Number(process.env.PULSE_SPLIT_COUNT ?? '0');

test.describe('Pulse Admin - ticket lifecycle (create, inspect, process, scan, invoice + cash, handover)', () => {
  test.describe.configure({ mode: 'serial' });

  test('ORD-E2E ticket goes from creation to handover', async ({ api, storeId, customer, createdOrders, page }) => {
    test.setTimeout(180_000);
    let order!: CreatedOrder;
    let remaining: Garment[] = [];
    let subOrderId: string | undefined;

    await test.step('ORD-01 Create ticket (5 x Clean/Shirt, Hanging)', async () => {
      const res = await api.createOrder({ customerId: customer.id, storeId, addressId: customer.addressId, quantity: QTY });
      const body = await api.json<{ message: string; order: { id: string; orderNumber: string }; garments: Garment[] }>(res, 'POST /orders');
      order = { id: body.order.id, orderNumber: body.order.orderNumber, garments: body.garments };
      createdOrders.add(order.id);
      await recordCase({
        caseId: 'ORD-01',
        inputFields: { customer: customer.label, quantity: QTY, orderType: 'store_dropoff', runId: RUN_ID },
        expected: 'Order created successfully; one garment + GT tag per unit',
        observed: `${body.message}; ${order.orderNumber}; ${order.garments.length} garments`,
      });
      expect(body.message).toContain('Order created successfully');
      expect(order.garments).toHaveLength(QTY);
      for (const g of order.garments) {
        // Tag prefix differs by environment (GT... on the JMeter host, IT... on press2india staging).
        expect(g.garmentTagNumber, 'every garment has a tag number').toMatch(/^[A-Z]{2}\d{6,}$/);
      }
    });

    await test.step('ORD-02 Read ticket, Item column, challan and payments', async () => {
      const detail = await api.json<any>(await api.order(order.id), 'GET /orders/{id}');
      expect(JSON.stringify(detail)).toContain(order.orderNumber);
      const items = await api.listGarments(order.id);
      expect(items.map((g) => g.garmentTagNumber).sort()).toEqual(order.garments.map((g) => g.garmentTagNumber).sort());
      await api.expectStatus(await api.orderChallan(order.id), 200, 'GET /orders/{id}/challan');
      await api.expectStatus(await api.orderPayments(order.id), 200, 'GET /orders/{id}/payments');
      const activity = await api.orderActivityLog(order.id);
      expect.soft(activity.status(), 'activity log readable').toBe(200);
      // Documented expected 404s in the plan (not yet invoiced / no credit note).
      await api.expectStatus(await api.orderInvoice(order.id), [200, 404], 'GET /orders/{id}/invoice');
      await api.expectStatus(await api.orderCreditNote(order.id), [200, 404], 'GET /orders/{id}/credit-note');
      await api.expectStatus(await api.familyGroup(customer.id), [200, 404], 'GET family-group');
      await recordCase({ caseId: 'ORD-02', expected: 'Order readable; Item column matches created GT ids', observed: `${items.length} garments listed` });
    });

    if (SPLIT_COUNT <= 0) remaining = order.garments; // no split: every garment goes through the flow
    if (SPLIT_COUNT > 0) await test.step(`ORD-03 Split ${SPLIT_COUNT} garments into a sub-order`, async () => {
      const toSplit = order.garments.slice(0, SPLIT_COUNT);
      const res = await api.splitOrder(order.id, toSplit.map((g) => g.id));
      const body = await api.json<{ message: string; subOrder?: { id: string; orderNumber: string } }>(res, 'POST /orders/{id}/split');
      if (body.subOrder?.id) { subOrderId = body.subOrder.id; createdOrders.add(subOrderId); }
      remaining = (await api.listGarments(order.id)).filter((g) => !toSplit.some((s) => s.id === g.id));
      await recordCase({
        caseId: 'ORD-03',
        inputFields: { garmentsSplit: SPLIT_COUNT },
        expected: 'Sub-order created successfully; parent keeps the rest',
        observed: `${body.message}; parent garments left: ${remaining.length}`,
      });
      expect(body.message).toMatch(/created successfully/i);
      expect(body.subOrder?.id, 'sub-order id').toBeTruthy();
      expect(remaining).toHaveLength(QTY - SPLIT_COUNT);
    });

    await test.step('ORD-04 Inspect then send each remaining garment to processing', async () => {
      for (const g of remaining) {
        const r = await api.setGarmentStatus(g.id, 'in_inspection', 'Bulk-marked inspected');
        await api.expectStatus(r, 200, 'POST status in_inspection');
        expect(await r.text()).toContain('in_inspection');
      }
      for (const g of remaining) {
        const r = await api.setGarmentStatus(g.id, 'in_process', 'Sent to processing after inspection');
        await api.expectStatus(r, 200, 'POST status in_process');
        expect(await r.text()).toContain('in_process');
      }
      await recordCase({ caseId: 'ORD-04', expected: 'All remaining garments in_process', observed: `${remaining.length} garments updated` });
    });

    await test.step('ORD-05 Scan each GT id from the Item column and fast-track to ready', async () => {
      const toScan = (await api.listGarments(order.id)).filter((g) => g.status === 'in_process');
      expect(toScan.map((g) => g.id).sort()).toEqual(remaining.map((g) => g.id).sort());
      for (const g of toScan) {
        const found = await api.json<Garment>(await api.lookupGarment(g.garmentTagNumber), 'GET /garments/lookup');
        expect(found.garmentTagNumber, 'lookup returns the scanned GT').toBe(g.garmentTagNumber);
        expect(found.orderId, 'GT belongs to this ticket').toBe(order.id);
        expect(found.status).toBe('in_process');
        const ready = await api.fastTrackReady(found.id, g.garmentTagNumber);
        await api.expectStatus(ready, 200, 'POST fast-track-ready');
        expect(await ready.text()).toContain('"status":"ready"');
        const ps = await api.garmentProcessStatus(found.id);
        if (ps.ok()) expect.soft((await ps.json())?.status, `process-status of ${g.garmentTagNumber}`).toBe('ready');
      }
      await recordCase({
        caseId: 'ORD-05',
        inputFields: { scanned: toScan.map((g) => g.garmentTagNumber).join(', ') },
        expected: 'Each scanned GT resolves to this ticket and becomes ready',
        observed: `${toScan.length} garments ready`,
      });
    });

    await test.step('ORD-06 Generate invoice and record full payment in cash', async () => {
      const r = await api.settleByCash(order.id);
      await api.expectStatus(await api.orderInvoice(order.id), 200, 'GET /orders/{id}/invoice (after generate)');
      await recordCase({
        caseId: 'ORD-06',
        inputFields: { paymentMode: 'cash', amount: r.paid },
        expected: 'Invoice generated; cash payment recorded; balance due 0',
        observed: `invoice HTTP ${r.invoiceStatus}; due before ${r.dueBefore}; payment HTTP ${r.paymentStatus ?? 'n/a'}; due after ${r.dueAfter}`,
      });
      expect(r.dueBefore, 'a fresh ticket has an amount to pay').toBeGreaterThan(0);
      expect(r.dueAfter, 'nothing left to pay before handover').toBeLessThan(0.01);
    });

    await test.step('ORD-07 Update delivery method, then hand over', async () => {
      const patch = await api.updateOrder(order.id, { deliveryMethod: 'store_pickup' });
      await api.expectStatus(patch, 200, 'PATCH /orders/{id}');
      expect(await patch.text()).toContain('Order updated');
      await api.expectStatus(await api.refundsDue(order.id), 200, 'GET refunds-due');
      const h = await api.handover(order.id, 'self');
      await api.expectStatus(h, 200, 'POST /orders/{id}/handover');
      const message = await serverMessage(h);
      expect(await h.text()).toContain('Order handed over');
      createdOrders.delete(order.id); // finished by the test itself
      if (subOrderId) {
        // The split sub-order is a ticket too: ready its garments, invoice + cash, hand over.
        const subActions = await api.completeOrderBestEffort(subOrderId);
        expect.soft(subActions.join('; '), 'sub-order paid and handed over').toMatch(/handover 200/);
        if (subActions.some((x) => x === 'handover 200')) createdOrders.delete(subOrderId);
        await recordCase({ caseId: 'ORD-07-SUB', inputFields: { ticket: 'split sub-order' }, expected: 'Sub-order invoiced, paid in cash and handed over', observed: subActions.join('; ') });
      }
      await recordCase({
        caseId: 'ORD-07',
        inputFields: { deliveryMethod: 'store_pickup', collectorType: 'self' },
        expected: 'Order updated; Order handed over',
        observed: message,
      });
    });

    await test.step('ORD-08 Read back handover', async () => {
      const details = await api.handoverDetails(order.id);
      await api.expectStatus(details, 200, 'GET /orders/{id}/handover');
      expect.soft(await details.text(), 'handover records collector type').toContain('self');
      await recordCase({ caseId: 'ORD-08', expected: 'Handover record readable', observed: `HTTP ${details.status()}` });
    });
    await test.step('ORD-09 UI: order details page shows the ticket and its tags', async () => {
      await loginUi(page);
      await page.goto(`${UI_ORIGIN}/dashboard/orders/status/${encodeURIComponent(order.id)}`);
      await assertNoShiftClosure(page);
      await expect(page.getByText(order.orderNumber).first()).toBeVisible({ timeout: 30_000 });
      const tag = remaining[0]?.garmentTagNumber ?? order.garments[0].garmentTagNumber;
      await expect.soft(page.getByText(tag).first(), 'a garment tag is listed').toBeVisible();
      await recordCase({ caseId: 'ORD-09', inputFields: { route: '/dashboard/orders/status/{id}' }, expected: 'Order number and tags visible', observed: 'Order details page rendered' });
    });

    await test.step('ORD-10 UI: scan the Items-column tags one after another', async () => {
      // Tags as listed in the order's Items column, scanned sequentially; a rejected tag moves on to the next.
      await page.goto(`${UI_ORIGIN}/dashboard/orders/status/${encodeURIComponent(order.id)}`);
      const tags = await new OrderDetailsPage(page).itemTags();
      const results = await new ScanItemPage(page).scanSequentially(tags, order.orderNumber);
      const rejected = results.filter((r) => !r.accepted);
      await recordCase({
        caseId: 'ORD-10',
        inputFields: { screen: SCAN_ROUTE, tags: tags.join(', ') },
        expected: 'Each tag from the Items column loads its item when scanned',
        observed: summarizeScans(results),
        error: rejected.length ? `${rejected.length} of ${results.length} scans rejected` : undefined,
        recovery: rejected.length ? 'Rejected tag skipped; next tag from the Items column scanned' : undefined,
      });
      expectAtLeastOneAccepted(results);
      expect.soft(rejected, 'scans rejected by the app').toEqual([]);
    });

  });
});
