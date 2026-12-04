/** Invoice and payment modules (INV-001 / INV-002): cash, UPI, card, wallet, partial. */
import { expect } from '@playwright/test';
import type { PaymentMode } from '../pulse-api';
import { record, requireOrder, type ScenarioContext } from './context';

function targetOf(ctx: ScenarioContext, which: 'order' | 'subOrder') {
  const t = which === 'order' ? requireOrder(ctx) : ctx.subOrder;
  if (!t) throw new Error('No sub-order in the context: run splitOrder() first.');
  return t;
}

/** INV-001: generate the invoice (accepts "already generated"). */
export async function generateInvoice(ctx: ScenarioContext, which: 'order' | 'subOrder' = 'order'): Promise<void> {
  const t = targetOf(ctx, which);
  const res = await ctx.api.generateInvoice(t.id);
  if (![200, 201].includes(res.status())) {
    await ctx.api.expectStatus(await ctx.api.orderInvoice(t.id), 200, 'GET /orders/{id}/invoice (already generated?)');
  }
  const due = await ctx.api.balanceDue(t.id);
  await record(ctx, {
    caseId: which === 'order' ? 'INV-001-INVOICE' : 'INV-001-INVOICE-SUB',
    inputFields: { order: t.orderNumber },
    expected: 'Invoice generated with an amount due',
    observed: `HTTP ${res.status()}; due ${due}`,
  });
  expect(due, 'invoice has an amount due').toBeGreaterThan(0);
}

/**
 * INV-001 / INV-002: pay the order. `amount` = 'full' (balance due), 'half' (partial) or a number.
 * UPI and card get a unique transaction reference. Wallet pays from the customer's wallet balance.
 * Never retried: the balance is re-read first, so an already-committed payment is not repeated.
 */
export async function pay(
  ctx: ScenarioContext,
  mode: PaymentMode,
  amount: 'full' | 'half' | number = 'full',
  which: 'order' | 'subOrder' = 'order',
): Promise<number> {
  const t = targetOf(ctx, which);
  const due = await ctx.api.balanceDue(t.id);
  expect(due, 'something is due before paying').toBeGreaterThan(0);
  const value = Number((amount === 'full' ? due : amount === 'half' ? Math.max(1, Math.floor(due / 2)) : Math.min(amount, due)).toFixed(2));
  const reference = mode === 'upi' || mode === 'card' ? `${ctx.runId}-${mode.toUpperCase()}-${Date.now()}` : undefined;
  if (mode === 'wallet') {
    const bal = await ctx.api.walletBalance(ctx.customer.id);
    expect(bal, `wallet balance (${bal}) covers ${value}`).toBeGreaterThanOrEqual(value);
  }
  const res = await ctx.api.payOrder(t.id, mode, value, reference);
  await ctx.api.expectStatus(res, [200, 201], `POST /orders/{id}/payments (${mode})`);
  const after = await ctx.api.balanceDue(t.id);
  ctx.payments.push({ mode, amount: value, status: res.status() });
  const id = `INV-00${amount === 'full' ? 1 : 2}-${mode.toUpperCase()}${which === 'subOrder' ? '-SUB' : ''}`;
  await record(ctx, {
    caseId: id,
    inputFields: { order: t.orderNumber, mode, amount: value, reference: reference ?? '-' },
    expected: `Payment recorded; due ${due} -> ${Number((due - value).toFixed(2))}`,
    observed: `HTTP ${res.status()}; due now ${after}`,
  });
  expect(after, 'balance reduced by the payment').toBeCloseTo(Math.max(0, due - value), 1);
  return after;
}
