/**
 * Shift module (AUTH-004 / FIN-002 groundwork). Store-based credentials: the store comes from the login.
 * ensureShiftOpen() opens a shift only when none is open, with actual = supposed carried from the last closure
 * (same rule as the JMeter shift plan). It never closes a shift.
 */
import { expect } from '@playwright/test';
import { PULSE } from '../pulse-config';
import { record, type ScenarioContext } from './context';

const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0) || 0);

export function buildOpenBody(closedShifts: any[], storeId: string, remarks = PULSE.shiftRemarks) {
  const closed = closedShifts.filter((s) => s.closing);
  const last = closed.sort((a, b) => n(b.closureNo ?? b.openingNo) - n(a.closureNo ?? a.openingNo))[0];
  const cl = last?.closing ?? {};
  const till = n(cl.actualCashInTill?.actual) - n(cl.actualCashInTill?.currClosureBanking);
  const bank = n(cl.banking?.inSafe) + n(cl.actualCashInTill?.currClosureBanking);
  const petty = n(cl.pettyCash?.actualBalance);
  const bal = (v: number) => (v > 0 ? { actual: v, denominations: { '1': v } } : { actual: v });
  return {
    openingBalances: { cashInTill: bal(till), banking: bal(bank), pettyCash: bal(petty), prepaidVouchers: { actual: n(cl.prepaidV?.inSafe) } },
    remarks,
    storeId,
  };
}

export async function ensureShiftOpen(ctx: ScenarioContext): Promise<string> {
  const { api, storeId } = ctx;
  const active = await api.json<{ shift: any | null }>(await api.activeShift(storeId), 'GET /shifts/active');
  if (active.shift?.status === 'open') {
    ctx.shiftId = active.shift.id;
    await record(ctx, { caseId: 'SHIFT-OPEN', expected: 'An open shift for the store', observed: `Shift ${active.shift.openingNo} already open` });
    return active.shift.id;
  }
  const closed = await api.json<{ shifts: any[] }>(await api.closedShifts(storeId), 'GET /shifts?status=closed');
  const body = buildOpenBody(closed.shifts ?? [], storeId);
  const res = await api.openShift(body);
  await api.expectStatus(res, [200, 201], 'POST /shifts (open)');
  const now = await api.json<{ shift: any }>(await api.activeShift(storeId), 'GET /shifts/active (after open)');
  expect(now.shift?.status, 'shift is open').toBe('open');
  ctx.shiftId = now.shift.id;
  await record(ctx, {
    caseId: 'SHIFT-OPEN',
    inputFields: { cashInTill: body.openingBalances.cashInTill.actual, banking: body.openingBalances.banking.actual, pettyCash: body.openingBalances.pettyCash.actual, remarks: body.remarks },
    expected: 'Shift opened with actual = supposed',
    observed: `Shift ${now.shift.openingNo} opened`,
  });
  return now.shift.id;
}
