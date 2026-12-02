/**
 * Error and negative cases preserved from the JMeter plans:
 *  - GT lookup validation (wrong GT / wrong ticket / wrong status)       -> "Validate scan" post-processor
 *  - Expected 404s (invoice, credit note)                               -> "Status 200|404" assertions
 *  - Handover of an already handed-over order (409 seen in run R7)
 *  - Ticket creation rejected for bad input                               -> "TICKET REJECTED" logging
 *  - Handover before payment is refused (handover without pay is disabled on staging)
 *  - Former defect (now fixed): simultaneous tickets collided on challan number -> kept as a regression guard
 */
import { test, expect } from '../helpers/pulse-fixtures';
import { RUN_ID } from '../helpers/pulse-config';
import { recordCase, serverMessage } from '../helpers/pulse-reporting';
import type { Garment, PulseApi } from '../helpers/pulse-api';

async function createOneGarmentTicket(api: PulseApi, storeId: string, customer: { id: string; addressId: string }, created: Set<string>) {
  const res = await api.createOrder({ customerId: customer.id, storeId, addressId: customer.addressId, quantity: 1 });
  const body = await api.json<{ order: { id: string; orderNumber: string }; garments: Garment[] }>(res, 'POST /orders');
  created.add(body.order.id);
  return { orderId: body.order.id, orderNumber: body.order.orderNumber, garment: body.garments[0] };
}

test.describe('Pulse Admin - negative and error handling', () => {
  test('NEG-01 Scanning an unknown GT id is rejected', async ({ api }) => {
    const gt = `ZZ${RUN_ID.replace(/\D/g, '').slice(-8)}999`;
    const res = await api.lookupGarment(gt);
    const msg = await serverMessage(res);
    await recordCase({
      caseId: 'NEG-01',
      inputFields: { gt },
      expected: 'Lookup fails (HTTP 404/4xx) - no garment for an unknown GT',
      observed: `HTTP ${res.status()} "${msg}"`,
      recovery: 'Operator re-scans the correct tag',
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  });

  test('NEG-02 Fast-track ready is refused for a garment that skipped inspection/processing', async ({ api, storeId, customer, createdOrders }) => {
    const t = await createOneGarmentTicket(api, storeId, customer, createdOrders);
    const res = await api.fastTrackReady(t.garment.id, t.garment.garmentTagNumber);
    const msg = await serverMessage(res);
    await recordCase({
      caseId: 'NEG-02',
      inputFields: { gt: t.garment.garmentTagNumber, currentStatus: t.garment.status },
      expected: 'HTTP 4xx - garment must be inspected and in process before ready (plan only scans in_process garments)',
      observed: `HTTP ${res.status()} "${msg}"`,
      recovery: 'Inspect and send to processing first (cleanup completes the ticket)',
    });
    expect(res.status(), 'server should enforce the processing workflow').toBeGreaterThanOrEqual(400);
  });

  test('NEG-03 Invoice and credit note are not available on a fresh ticket', async ({ api, storeId, customer, createdOrders }) => {
    const t = await createOneGarmentTicket(api, storeId, customer, createdOrders);
    const inv = await api.orderInvoice(t.orderId);
    const cn = await api.orderCreditNote(t.orderId);
    await recordCase({
      caseId: 'NEG-03',
      inputFields: { order: t.orderNumber },
      expected: 'HTTP 404 for invoice and credit note before invoicing (200 tolerated)',
      observed: `invoice ${inv.status()}, credit-note ${cn.status()}`,
    });
    expect([200, 404]).toContain(inv.status());
    expect([200, 404]).toContain(cn.status());
  });

  test('NEG-04 Handing over the same ticket twice is rejected', async ({ api, storeId, customer, createdOrders }) => {
    const t = await createOneGarmentTicket(api, storeId, customer, createdOrders);
    await api.expectStatus(await api.setGarmentStatus(t.garment.id, 'in_inspection', 'neg-04'), 200, 'in_inspection');
    await api.expectStatus(await api.setGarmentStatus(t.garment.id, 'in_process', 'neg-04'), 200, 'in_process');
    await api.expectStatus(await api.fastTrackReady(t.garment.id, t.garment.garmentTagNumber), 200, 'fast-track-ready');
    await api.expectStatus(await api.updateOrder(t.orderId, { deliveryMethod: 'store_pickup' }), 200, 'PATCH deliveryMethod');
    const settled = await api.settleByCash(t.orderId);
    expect(settled.dueAfter, 'paid in full before handover').toBeLessThan(0.01);
    await api.expectStatus(await api.handover(t.orderId), 200, 'first handover');
    createdOrders.delete(t.orderId);

    const again = await api.handover(t.orderId);
    const msg = await serverMessage(again);
    await recordCase({
      caseId: 'NEG-04',
      inputFields: { order: t.orderNumber, collectorType: 'self' },
      expected: 'Second handover rejected (HTTP 409 observed in load run R7)',
      observed: `HTTP ${again.status()} "${msg}"`,
    });
    expect([400, 409]).toContain(again.status());
  });

  test('NEG-07 Handover is refused while the ticket is unpaid', async ({ api, storeId, customer, createdOrders }) => {
    const t = await createOneGarmentTicket(api, storeId, customer, createdOrders);
    await api.expectStatus(await api.setGarmentStatus(t.garment.id, 'in_inspection', 'neg-07'), 200, 'in_inspection');
    await api.expectStatus(await api.setGarmentStatus(t.garment.id, 'in_process', 'neg-07'), 200, 'in_process');
    await api.expectStatus(await api.fastTrackReady(t.garment.id, t.garment.garmentTagNumber), 200, 'fast-track-ready');
    await api.expectStatus(await api.updateOrder(t.orderId, { deliveryMethod: 'store_pickup' }), 200, 'PATCH deliveryMethod');
    const due = await api.balanceDue(t.orderId);
    const res = await api.handover(t.orderId);
    const msg = await serverMessage(res);
    await recordCase({
      caseId: 'NEG-07',
      inputFields: { order: t.orderNumber, balanceDue: due },
      expected: 'HTTP 4xx - handover without payment is disabled',
      observed: `HTTP ${res.status()} "${msg}"`,
      recovery: 'Generate invoice and record cash payment, then hand over (done by cleanup)',
    });
    if (res.ok()) createdOrders.delete(t.orderId);
    expect(due, 'ticket has an unpaid balance').toBeGreaterThan(0);
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  });

  test('NEG-05 Ticket creation with a non-existent customer is rejected', async ({ api, storeId, customer }) => {
    const res = await api.createOrder({
      customerId: '00000000-0000-4000-8000-000000000000', storeId, addressId: customer.addressId, quantity: 1,
    });
    const msg = await serverMessage(res);
    await recordCase({
      caseId: 'NEG-05',
      inputFields: { customerId: '00000000-...(non-existent)', quantity: 1 },
      expected: 'HTTP 4xx with a validation message; no order created',
      observed: `HTTP ${res.status()} "${msg}"`,
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  });

  test('NEG-06 Ticket creation with zero quantity is rejected', async ({ api, storeId, customer }) => {
    const res = await api.createOrder({ customerId: customer.id, storeId, addressId: customer.addressId, quantity: 0 });
    const msg = await serverMessage(res);
    if (res.ok()) {
      // Unexpected acceptance: record it and complete whatever was created.
      const body = (await res.json().catch(() => ({}))) as { order?: { id: string } };
      if (body.order?.id) await api.completeOrderBestEffort(body.order.id);
    }
    await recordCase({
      caseId: 'NEG-06',
      inputFields: { quantity: 0 },
      expected: 'HTTP 4xx - at least one unit required',
      observed: `HTTP ${res.status()} "${msg}"`,
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
  });

  test('DEF-01 Tickets created at the same moment all succeed (challan number regression)', async ({ api, storeId, customer, createdOrders }) => {
    // Regression guard: this used to fail with "challannumber CHL-... already exists" (fixed on staging, 2026-12-02 run).
    test.setTimeout(120_000);
    const PARALLEL = 4;
    const results = await Promise.all(
      Array.from({ length: PARALLEL }, () =>
        api.createOrder({ customerId: customer.id, storeId, addressId: customer.addressId, quantity: 1 })),
    );
    const observedParts: string[] = [];
    for (const [i, r] of results.entries()) {
      if (r.ok()) {
        const body = (await r.json()) as { order?: { id: string } };
        if (body.order?.id) createdOrders.add(body.order.id);
      }
      observedParts.push(`#${i + 1}: ${r.status()} "${await serverMessage(r)}"`);
    }
    const observed = observedParts.join(' | ');
    const rejected = results.filter((r) => !r.ok()).length;
    await recordCase({
      caseId: 'DEF-01',
      inputFields: { parallelTickets: PARALLEL, quantityEach: 1 },
      expected: 'All tickets created with distinct challan numbers',
      observed,
      error: rejected ? `${rejected} of ${PARALLEL} rejected (challan number collision)` : undefined,
      recovery: 'Created tickets are completed by fixture cleanup',
    });
    expect(rejected, observed).toBe(0);
  });
});
