/** Garment processing modules: inspection (ORD-003) and processing to ready (ORD-005). */
import { expect } from '@playwright/test';
import { isPreInspection } from '../pulse-api';
import { record, requireOrder, type ScenarioContext } from './context';

/**
 * Garments of the order (or sub-order) that are still in the normal flow: the context's garment list decides,
 * so a garment taken out of the flow (e.g. an approved return) is not inspected/processed again.
 */
async function garmentsOf(ctx: ScenarioContext, which: 'order' | 'subOrder') {
  const target = which === 'order' ? requireOrder(ctx) : ctx.subOrder;
  if (!target) throw new Error('No sub-order in the context: run splitOrder() first.');
  const inFlow = new Set((which === 'order' ? ctx.garments : target.garments).map((g) => g.id));
  const all = await ctx.api.listGarments(target.id);
  return { target, garments: inFlow.size ? all.filter((g) => inFlow.has(g.id)) : all };
}

/** ORD-003: every garment of the order -> in_inspection. */
export async function inspect(ctx: ScenarioContext, which: 'order' | 'subOrder' = 'order'): Promise<void> {
  const { target, garments } = await garmentsOf(ctx, which);
  const todo = garments.filter((g) => isPreInspection(g.status));
  for (const g of todo) {
    const r = await ctx.api.setGarmentStatus(g.id, 'in_inspection', 'inspected');
    await ctx.api.expectStatus(r, 200, `in_inspection ${g.garmentTagNumber}`);
  }
  await record(ctx, {
    caseId: which === 'order' ? 'ORD-003' : 'ORD-003-SUB',
    inputFields: { order: target.orderNumber, garments: todo.length },
    expected: 'Garments move to inspection',
    observed: `${todo.length} inspected`,
  });
}

/** ORD-005: in_process, then scan each tag (lookup) and mark it ready. Re-checks status before each change. */
export async function processToReady(ctx: ScenarioContext, which: 'order' | 'subOrder' = 'order'): Promise<void> {
  const { target, garments } = await garmentsOf(ctx, which);
  for (const g of garments.filter((x) => x.status === 'in_inspection')) {
    await ctx.api.expectStatus(await ctx.api.setGarmentStatus(g.id, 'in_process', 'sent to processing'), 200, `in_process ${g.garmentTagNumber}`);
  }
  const scanned: string[] = [];
  for (const g of (await garmentsOf(ctx, which)).garments) {
    if (g.status === 'ready') continue;
    const found = await ctx.api.json<any>(await ctx.api.lookupGarment(g.garmentTagNumber), 'GET /garments/lookup');
    expect(found.orderId, `${g.garmentTagNumber} belongs to ${target.orderNumber}`).toBe(target.id);
    if (found.status === 'ready') continue; // already committed: never repeat a state change
    await ctx.api.expectStatus(await ctx.api.fastTrackReady(found.id, g.garmentTagNumber), 200, `fast-track-ready ${g.garmentTagNumber}`);
    scanned.push(g.garmentTagNumber);
  }
  const statuses = (await garmentsOf(ctx, which)).garments.map((g) => g.status);
  await record(ctx, {
    caseId: which === 'order' ? 'ORD-005' : 'ORD-005-SUB',
    inputFields: { order: target.orderNumber, scanned: scanned.join(', ') },
    expected: 'All garments ready',
    observed: statuses.join(', '),
  });
  expect(statuses.every((s) => s === 'ready'), `statuses: ${statuses.join(', ')}`).toBe(true);
}
