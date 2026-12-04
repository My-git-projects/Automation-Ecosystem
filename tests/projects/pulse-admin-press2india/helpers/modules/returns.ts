/**
 * Returns modules:
 *  - requestItemReturn(): "Request Item Return" on garments (approval type return_item), optional approval.
 *  - salesReturn(): Sales Return on an invoiced order (credit note; refund to wallet by default), preview first.
 */
import { expect, test } from '@playwright/test';
import { record, requireOrder, type ScenarioContext } from './context';
import { serverMessage } from '../pulse-reporting';

export async function requestItemReturn(
  ctx: ScenarioContext,
  opts: { count?: number; reason?: string; approve?: boolean } = {},
): Promise<void> {
  const order = requireOrder(ctx);
  const picked = ctx.garments.slice(0, opts.count ?? 1);
  const results: string[] = [];
  for (const g of picked) {
    const res = await ctx.api.requestGarmentReturn(g.id, opts.reason ?? 'customer asked to return the item', false);
    await ctx.api.expectStatus(res, [200, 201], `POST /garments/{id}/action/return ${g.garmentTagNumber}`);
    results.push(`${g.garmentTagNumber}: requested`);
    if (opts.approve) {
      const approvalResponse = await ctx.api.approvalRequests(`entityType=garment&entityId=${g.id}&type=return_item`);
      let list: any;
      try { list = await approvalResponse.json(); } catch { list = undefined; }
      const candidateRows = Array.isArray(list) ? list : list?.requests ?? list?.data ?? list?.items ?? list?.approvalRequests ?? [];
      const rows: any[] = Array.isArray(candidateRows) ? candidateRows : [];
      const pending = rows.find((r) => (r.type ?? r.approvalType) === 'return_item' && (r.status ?? 'pending') === 'pending');
      if (!approvalResponse.ok() || !pending) {
        const summary = {
          httpStatus: approvalResponse.status(),
          topLevelKeys: Array.isArray(list) ? [] : list && typeof list === 'object' ? Object.keys(list) : [],
          rowCount: rows.length,
          sampleRows: rows.slice(0, 3).map((row) => ({
            keys: row && typeof row === 'object' ? Object.keys(row) : [],
            type: row?.type ?? null,
            approvalType: row?.approvalType ?? null,
            status: row?.status ?? null,
            entityType: row?.entityType ?? null,
            entityId: row?.entityId ?? null,
          })),
        };
        await test.info().attach('return-approval-response-summary', {
          body: JSON.stringify(summary, null, 2),
          contentType: 'application/json',
        });
      }
      await ctx.api.expectStatus(approvalResponse, 200, 'GET /approval-requests');
      expect(pending, `pending return approval for ${g.garmentTagNumber}`).toBeTruthy();
      // Action value is not visible in the captured bundle code; "approve" first, then "approved".
      let res2 = await ctx.api.resolveApproval(pending.id, 'approve', 'approved by automation');
      if (res2.status() === 400 || res2.status() === 422) res2 = await ctx.api.resolveApproval(pending.id, 'approved', 'approved by automation');
      await ctx.api.expectStatus(res2, [200, 201], 'POST /approval-requests/{id}/resolve');
      results.push(`${g.garmentTagNumber}: approved`);
    }
  }
  await record(ctx, {
    caseId: opts.approve ? 'ORD-RETURN-APPROVED' : 'ORD-RETURN-REQUEST',
    inputFields: { order: order.orderNumber, garments: picked.length, approve: !!opts.approve },
    expected: opts.approve ? 'Return requested and approved' : 'Return request raised for manager approval',
    observed: results.join('; '),
  });
}

/**
 * Sales Return (credit note) for `count` garments of an invoiced order. Body as sent by the UI:
 * { reason, returnedItems: [{ orderItemId, garmentId, serviceId, serviceType, quantity: 1, amount, reason }],
 *   refundMethod?: 'wallet' | 'cash' | 'bank_account', cashShiftId? }.
 */
export async function salesReturn(
  ctx: ScenarioContext,
  opts: { count?: number; reason?: string; refundMethod?: 'wallet' | 'cash' } = {},
): Promise<void> {
  const order = requireOrder(ctx);
  const detail = await ctx.api.json<any>(await ctx.api.order(order.id), 'GET /orders/{id}');
  const items: any[] = detail?.items ?? detail?.order?.items ?? [];
  const garments = await ctx.api.listGarments(order.id);
  const picked = garments.slice(0, opts.count ?? 1);
  const reason = `${ctx.runId} ${opts.reason ?? 'quality issue reported by customer'}`;
  const returnedItems = picked.map((g: any) => {
    const item = items.find((i) => i.id === g.orderItemId) ?? items[0] ?? {};
    const raw = g.serviceType ?? item.serviceType;
    const qty = Number(item.quantity ?? 1) || 1;
    return {
      orderItemId: g.orderItemId ?? item.id,
      garmentId: g.id,
      serviceId: g.serviceId ?? item.serviceId,
      serviceType: ['main', 'additional'].includes(raw) ? raw : 'main',
      quantity: 1,
      amount: Number(item.unitPrice ?? (Number(item.totalPrice ?? 0) / qty)) || 0,
      reason,
    };
  });
  const paid = (await ctx.api.balanceDue(order.id)) < 0.01;
  const refundMethod = opts.refundMethod ?? 'wallet';
  const body: Record<string, unknown> = { reason, returnedItems };
  if (paid) {
    body.refundMethod = refundMethod;
    if (refundMethod === 'cash') body.cashShiftId = ctx.shiftId;
  }
  const preview = await ctx.api.salesReturnPreview(order.id, body);
  if (!preview.ok()) {
    await record(ctx, { caseId: 'ORD-SALES-RETURN', inputFields: { order: order.orderNumber, items: picked.length }, expected: 'Preview accepted', error: `Preview HTTP ${preview.status()}: ${await serverMessage(preview)}` });
  }
  await ctx.api.expectStatus(preview, [200, 201], 'POST sales-return?preview=true');
  const quote = ((await preview.json()) as any)?.quote;
  const res = await ctx.api.salesReturn(order.id, body);
  await ctx.api.expectStatus(res, [200, 201], 'POST /orders/{id}/sales-return');
  const created = (await res.json()) as any;
  const list = await ctx.api.json<any>(await ctx.api.orderSalesReturns(order.id), 'GET /orders/{id}/sales-returns');
  await record(ctx, {
    caseId: 'ORD-SALES-RETURN',
    inputFields: { order: order.orderNumber, items: picked.map((g) => g.garmentTagNumber).join(', '), refundMethod: paid ? refundMethod : 'n/a (unpaid)' },
    expected: 'Sales return created with a credit note',
    observed: `credit note ${created?.salesReturn?.creditNoteNumber ?? '?'}; quote ${JSON.stringify(quote ?? {}).slice(0, 120)}; returns listed: ${(Array.isArray(list) ? list : list?.salesReturns ?? []).length}`,
  });
  expect(created?.salesReturn ?? created, 'sales return created').toBeTruthy();
}
