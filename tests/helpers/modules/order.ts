/** Order modules: create (ORD-001), split (ORD-006), handover. */
import { expect } from '@playwright/test';
import type { Garment } from '../pulse-api';
import { record, requireOrder, type ScenarioContext } from './context';

/** ORD-001: create a walk-in ticket (Clean / Shirt by default, PULSE_SERVICE_ID / PULSE_ITEM_ID to change). */
export async function createOrder(ctx: ScenarioContext, opts: { quantity?: number } = {}): Promise<void> {
  const quantity = opts.quantity ?? 2;
  const res = await ctx.api.createOrder({ customerId: ctx.customer.id, storeId: ctx.storeId, addressId: ctx.customer.addressId, quantity });
  const body = await ctx.api.json<{ message: string; order: { id: string; orderNumber: string }; garments: Garment[] }>(res, 'POST /orders');
  ctx.order = { id: body.order.id, orderNumber: body.order.orderNumber, garments: body.garments };
  ctx.garments = [...body.garments];
  ctx.created.add(body.order.id);
  await record(ctx, {
    caseId: 'ORD-001',
    inputFields: { customer: ctx.customer.label, quantity, runId: ctx.runId },
    expected: 'Order created; one garment tag per unit',
    observed: `${body.message}; ${body.order.orderNumber}; tags ${body.garments.map((g) => g.garmentTagNumber).join(', ')}`,
  });
  expect(body.message).toContain('Order created successfully');
  expect(body.garments).toHaveLength(quantity);
}

/** ORD-006 (split): move `count` garments into a sub-order. Remaining garments stay on the parent. */
export async function splitOrder(ctx: ScenarioContext, count = 1): Promise<void> {
  const order = requireOrder(ctx);
  expect(ctx.garments.length, 'split needs at least 2 garments on the order').toBeGreaterThan(count);
  const moved = ctx.garments.slice(0, count);
  const res = await ctx.api.splitOrder(order.id, moved.map((g) => g.id));
  const body = await ctx.api.json<{ message: string; subOrder?: { id: string; orderNumber: string } }>(res, 'POST /orders/{id}/split');
  expect(body.subOrder?.id, 'sub-order created').toBeTruthy();
  ctx.subOrder = { id: body.subOrder!.id, orderNumber: body.subOrder!.orderNumber, garments: moved };
  ctx.created.add(body.subOrder!.id);
  ctx.garments = ctx.garments.slice(count);
  await record(ctx, {
    caseId: 'ORD-006-SPLIT',
    inputFields: { moved: moved.map((g) => g.garmentTagNumber).join(', ') },
    expected: 'Sub-order created; parent keeps the rest',
    observed: `${body.message}; sub-order ${body.subOrder!.orderNumber}; parent keeps ${ctx.garments.length}`,
  });
}

/** Handover to the customer at the store (requires all garments ready and nothing due). */
export async function handover(ctx: ScenarioContext, which: 'order' | 'subOrder' = 'order'): Promise<void> {
  const target = which === 'order' ? requireOrder(ctx) : ctx.subOrder;
  if (!target) throw new Error('No sub-order in the context: run splitOrder() first.');
  await ctx.api.expectStatus(await ctx.api.updateOrder(target.id, { deliveryMethod: 'store_pickup' }), 200, 'PATCH deliveryMethod');
  const res = await ctx.api.handover(target.id, 'self');
  await ctx.api.expectStatus(res, 200, 'POST /orders/{id}/handover');
  ctx.created.delete(target.id);
  await record(ctx, {
    caseId: which === 'order' ? 'ORD-HANDOVER' : 'ORD-HANDOVER-SUB',
    inputFields: { order: target.orderNumber, collectorType: 'self' },
    expected: 'Order handed over to the customer',
    observed: (await res.text()).slice(0, 120),
  });
  expect(await res.text()).toContain('Order handed over');
}
