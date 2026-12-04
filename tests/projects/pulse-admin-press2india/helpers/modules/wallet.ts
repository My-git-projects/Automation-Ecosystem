/** Wallet module (CUS-002): top-up by cash / UPI / card / net banking and balance checks. */
import { expect } from '@playwright/test';
import type { TopupMode } from '../pulse-api';
import { record, type ScenarioContext } from './context';

export async function walletTopUp(ctx: ScenarioContext, amount: number, mode: TopupMode = 'cash'): Promise<number> {
  const MIN_TOPUP = Number(process.env.PULSE_WALLET_MIN_TOPUP ?? 500);
  const topUp = Math.max(amount, MIN_TOPUP);
  const before = await ctx.api.walletBalance(ctx.customer.id);
  const res = await ctx.api.walletRecharge(ctx.customer.id, topUp, mode, `${ctx.runId} automated top-up`, ctx.storeId);
  await ctx.api.expectStatus(res, [200, 201], `POST wallet/recharge (${mode})`);
  const after = await ctx.api.walletBalance(ctx.customer.id);
  await record(ctx, {
    caseId: `CUS-002-TOPUP-${mode.toUpperCase()}`,
    inputFields: { customer: ctx.customer.label, amount: topUp, mode },
    expected: `Balance ${before} -> ${before + topUp}`,
    observed: `HTTP ${res.status()}; balance ${after}`,
  });
  expect(after, 'wallet balance increased by the top-up').toBeCloseTo(before + topUp, 1);
  return after;
}
