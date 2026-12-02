/**
 * Petty cash register module (FIN-001).
 * Reads (balance, register entries) use endpoints confirmed in the app bundle. The create-entry request body
 * is NOT in the captured bundle (the petty cash screen loads a separate chunk), so creation uses a body
 * template you provide in PULSE_PETTY_CASH_ENTRY (JSON; "{amount}", "{storeId}", "{runId}" are replaced),
 * captured once from the browser's network tab. Without it, creation is skipped with a clear message.
 */
import { expect, test } from '@playwright/test';
import { record, type ScenarioContext } from './context';

function entryTemplate(): string | undefined {
  return process.env.PULSE_PETTY_CASH_ENTRY;
}

export async function pettyCashBalance(ctx: ScenarioContext): Promise<number> {
  const body = await ctx.api.json<any>(await ctx.api.pettyCashBalance(ctx.storeId), 'GET /petty-cash/balance');
  return Number(body?.balance ?? body?.available ?? body?.amount ?? 0) || 0;
}

export async function addPettyCashEntry(ctx: ScenarioContext, amount = 10): Promise<void> {
  const template = entryTemplate();
  const before = await pettyCashBalance(ctx);
  const entries = await ctx.api.pettyCashRegisterEntries(ctx.storeId);
  await ctx.api.expectStatus(entries, 200, 'GET /petty-cash/register-entries');
  if (!template) {
    await record(ctx, { caseId: 'FIN-001-PETTY-ENTRY', expected: 'Register entry created', observed: `balance ${before}; entries readable`, error: 'Create body not captured yet (set PULSE_PETTY_CASH_ENTRY)' });
    test.skip(true, 'Petty cash entry body not captured yet: record one entry in the UI with the network tab open and set PULSE_PETTY_CASH_ENTRY.');
    return;
  }
  const body = JSON.parse(template.replace(/"\{amount\}"|\{amount\}/g, String(amount)).replace(/\{storeId\}/g, ctx.storeId).replace(/\{runId\}/g, ctx.runId));
  const res = await ctx.api.createPettyCashRegisterEntry(body);
  await ctx.api.expectStatus(res, [200, 201], 'POST /petty-cash/register-entries');
  const after = await pettyCashBalance(ctx);
  await record(ctx, {
    caseId: 'FIN-001-PETTY-ENTRY',
    inputFields: { amount, storeId: ctx.storeId },
    expected: 'Register entry created; balance changes by the entry amount',
    observed: `HTTP ${res.status()}; balance ${before} -> ${after}`,
  });
  expect(Math.abs(after - before), 'balance moved by the entry amount').toBeCloseTo(amount, 1);
}
