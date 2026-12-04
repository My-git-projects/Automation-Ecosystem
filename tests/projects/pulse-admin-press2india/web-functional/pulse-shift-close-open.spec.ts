/**
 * Source: Pulse_Shift_Close_Open.jmx (from shift_close.har + shift_open.har), single user.
 *
 * Changes real store state (closes the current shift and opens the next one), so it only runs when
 * PULSE_ENABLE_SHIFT_TESTS=true. Run it against a store that is not in use by other testers.
 * State is restored in spirit: the store always ends with an open shift.
 *
 * Form rules (adapted to the current staging close API):
 *  Close: Petty Cash Actual Balance = Balance; Card & UPI Actual Settlement = expected collections (zero difference);
 *         Actual Cash in Till = current supposed (the +ve of the difference shown);
 *         Curr. Closure Banking = actual - previous actual cash in till; Remarks = ok.
 *  Open:  Cash in Till / Banking / Petty Cash actual = supposed (carried from the last closure); Remarks = ok.
 */
import { test, expect } from '../helpers/pulse-fixtures';
import { PULSE } from '../helpers/pulse-config';
import { recordCase, serverMessage } from '../helpers/pulse-reporting';

const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0) || 0);
const den = (v: number) => (v > 0 ? { '1': v } : undefined);

function buildCloseBody(active: any, collected: any, remarks = PULSE.shiftRemarks) {
  const op = active.opening ?? {};
  const col = collected.collections ?? {};
  const collections: Record<string, number> = Object.fromEntries(
    ['cash', 'card', 'cheque', 'pgLink', 'upi', 'ppVoucher', 'wallet'].map((k) => [k, n(col[k])]));
  collections.total = Object.values(collections).reduce((a, b) => a + b, 0);
  const wc = collected.walletCollections ?? {};
  const wallet: Record<string, number> = Object.fromEntries(
    ['cash', 'card', 'upi', 'netBanking', 'ppVoucher'].map((k) => [k, n(wc[k])]));
  wallet.total = Object.values(wallet).reduce((a, b) => a + b, 0);
  const bankSup = n(collected.bankingSupposed);
  const ppSup = n(op.prepaidVouchers?.actual) + collections.ppVoucher;
  const pc = collected.pettyCash ?? {};
  const pettyPrev = n(op.pettyCash?.actual);
  const pettyBal = pettyPrev + n(pc.recvFromFinance) - n(pc.used);
  // Shift Closure includes card/UPI collections from both orders and wallet collections.
  const expectedSettlement = collections.card + collections.upi + wallet.card + wallet.upi;
  const prevSupTill = n(op.cashInTill?.supposed ?? op.cashInTill?.actual);
  const prevActTill = n(op.cashInTill?.actual);
  const currSupTill = prevActTill + n(collected.cashReceived) - n(collected.reimbursement);
  const closureBanking = Math.max(currSupTill - prevActTill, 0);
  const denominations: Record<string, Record<string, number>> = {};
  if (den(pettyBal)) denominations['pettyCash.actualBalance'] = den(pettyBal)!;
  if (den(currSupTill)) denominations['actualCashInTill.actual'] = den(currSupTill)!;
  if (den(closureBanking)) denominations['actualCashInTill.currClosureBanking'] = den(closureBanking)!;
  return {
    collections,
    walletCollections: wallet,
    banking: { supposed: bankSup, deposited: 0, inSafe: bankSup, cumulativeDiff: 0 },
    prepaidV: { supposed: ppSup, sentToAc: 0, inSafe: ppSup },
    pettyCash: {
      prevSupposed: pettyPrev, recvFromFinance: n(pc.recvFromFinance), used: n(pc.used), disapprovedAmt: n(pc.disapprovedAmt),
      balance: pettyBal, actualBalance: pettyBal, difference: 0, cumulativeDiff: 0,
    },
    cardPgSettlement: { actualSettlement: expectedSettlement, difference: 0, expectedSettlement },
    ppVoucher: { currSupVoucher: ppSup, actualVoucher: ppSup, difference: 0, cumulativeDiff: 0 },
    register: {
      prevSupCashInTill: prevSupTill, prevActCashInTill: prevActTill, cashReceived: n(collected.cashReceived),
      reimbursement: n(collected.reimbursement), currSupCashInTill: currSupTill,
    },
    actualCashInTill: { actual: currSupTill, difference: 0, cumulativeDiff: 0, currClosureBanking: closureBanking },
    revenue: collected.revenue ?? {},
    salesReturn: collected.salesReturn ?? {},
    orderSummary: collected.orderSummary ?? {},
    denominations,
    remarks,
  };
}

function buildOpenBody(closedShifts: any[], storeId: string, remarks = PULSE.shiftRemarks) {
  const closed = closedShifts.filter((s) => s.closing);
  const last = closed.sort((a, b) => n(b.closureNo ?? b.openingNo) - n(a.closureNo ?? a.openingNo))[0];
  const cl = last?.closing ?? {};
  const till = n(cl.actualCashInTill?.actual) - n(cl.actualCashInTill?.currClosureBanking);
  const bank = n(cl.banking?.inSafe) + n(cl.actualCashInTill?.currClosureBanking);
  const petty = n(cl.pettyCash?.actualBalance);
  const bal = (v: number) => (v > 0 ? { actual: v, denominations: { '1': v } } : { actual: v });
  return {
    body: {
      openingBalances: { cashInTill: bal(till), banking: bal(bank), pettyCash: bal(petty), prepaidVouchers: { actual: n(cl.prepaidV?.inSafe) } },
      remarks,
      storeId,
    },
    supposed: { cashInTill: till, banking: bank, pettyCash: petty, fromClosureNo: last?.closureNo ?? null },
  };
}

test.describe('Pulse Admin - shift close and open (opt-in)', () => {
  test.skip(!PULSE.shiftTestsEnabled, 'Set PULSE_ENABLE_SHIFT_TESTS=true to close/open a real staging shift.');
  test.describe.configure({ mode: 'serial' });

  test('SHIFT-01 Close the open shift (if prompted) and open the next one', { annotation: { type: 'case-id', description: 'SHIFT-01' } }, async ({ api, storeId }) => {
    test.setTimeout(120_000);
    const active = await api.json<{ shift: any | null }>(await api.activeShift(storeId), 'GET /shifts/active');
    const prompted = active.shift?.status === 'open' ? 'closure' : active.shift ? `unexpected:${active.shift.status}` : 'opening';
    expect(prompted, 'active shift must be open or absent').not.toMatch(/^unexpected/);

    if (prompted === 'closure') {
      await test.step('SHIFT-CLOSE Close current shift with form rules', async () => {
        const collected = await api.json<any>(await api.shiftCollected(active.shift.id), 'GET /shifts/{id}/collected');
        const body = buildCloseBody(active.shift, collected);
        const res = await api.closeShift(active.shift.id, body);
        const msg = await serverMessage(res);
        await recordCase({
          caseId: 'SHIFT-CLOSE',
          inputFields: {
            shiftNo: active.shift.openingNo,
            actualCashInTill: body.actualCashInTill.actual,
            currClosureBanking: body.actualCashInTill.currClosureBanking,
            pettyActualBalance: body.pettyCash.actualBalance,
            cardUpiActualSettlement: body.cardPgSettlement.actualSettlement,
            remarks: body.remarks,
          },
          expected: `Shift ${active.shift.openingNo} closed.`,
          observed: `HTTP ${res.status()} "${msg}"`,
          error: res.ok() ? undefined : msg,
          recovery: res.ok() ? undefined : 'Shift left open; close it from the UI and review the rejected field',
        });
        await api.expectStatus(res, 200, 'POST /shifts/{id}/close');
        expect(msg).toMatch(/closed\./i);
        const after = await api.json<{ shift: unknown }>(await api.activeShift(storeId), 'GET /shifts/active (after close)');
        expect(after.shift, 'no active shift after closing').toBeNull();
      });
    }

    await test.step('SHIFT-OPEN Open next shift with actual = supposed', async () => {
      const closed = await api.json<{ shifts: any[] }>(await api.closedShifts(storeId), 'GET /shifts?status=closed');
      const { body, supposed } = buildOpenBody(closed.shifts ?? [], storeId);
      const res = await api.openShift(body);
      const msg = await serverMessage(res);
      await recordCase({
        caseId: 'SHIFT-OPEN',
        inputFields: { ...supposed, remarks: body.remarks, prompted } as Record<string, string | number | boolean>,
        expected: 'Shift N opened.; active shift status open',
        observed: `HTTP ${res.status()} "${msg}"`,
        error: res.ok() ? undefined : msg,
        recovery: res.ok() ? undefined : 'Open the shift manually from the UI (store would otherwise block tickets)',
      });
      await api.expectStatus(res, 200, 'POST /shifts');
      expect(msg).toMatch(/opened\./i);
      const now = await api.json<{ shift: any }>(await api.activeShift(storeId), 'GET /shifts/active (after open)');
      expect(now.shift?.status).toBe('open');
      expect(now.shift?.opening?.cashInTill?.actual).toBe(supposed.cashInTill);
    });
  });

  test('SHIFT-NEG-01 Opening a second shift while one is open is rejected', { annotation: { type: 'case-id', description: 'SHIFT-NEG-01' } }, async ({ api, storeId }) => {
    const active = await api.json<{ shift: any | null }>(await api.activeShift(storeId), 'GET /shifts/active');
    test.skip(active.shift?.status !== 'open', 'Needs an open shift (run SHIFT-01 first).');
    const res = await api.openShift({
      openingBalances: { cashInTill: { actual: 0 }, banking: { actual: 0 }, pettyCash: { actual: 0 }, prepaidVouchers: { actual: 0 } },
      remarks: 'ok', storeId,
    });
    const msg = await serverMessage(res);
    await recordCase({
      caseId: 'SHIFT-NEG-01',
      inputFields: { storeHasOpenShift: true },
      expected: 'HTTP 4xx - only one active shift per store',
      observed: `HTTP ${res.status()} "${msg}"`,
    });
    expect(res.status()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);
  });
});
