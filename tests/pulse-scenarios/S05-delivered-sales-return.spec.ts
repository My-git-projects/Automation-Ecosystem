/**
 * Scenario S05: Delivered order, then sales return refunded to the wallet.
 * Built only from modules (tests/helpers/modules); each module step is its own dashboard case "S05:<case>".
 */
import { test } from '../helpers/pulse-fixtures';
import { ensureShiftOpen, payAndHandover, readyOrder, salesReturn, saveContext } from '../helpers/modules';

test.describe.configure({ mode: 'serial' });

test('S05 Delivered order, then sales return refunded to the wallet', async ({ ctx }) => {
  test.setTimeout(240_000);
  ctx.scenarioId = 'S05';
  try {
    await ensureShiftOpen(ctx);
    await readyOrder(ctx, 2);
    await payAndHandover(ctx, 'cash');
    await salesReturn(ctx, { count: 1, refundMethod: 'wallet' });
  } finally {
    saveContext(ctx, 'S05-delivered-sales-return'); // ids only - lets a later run continue this scenario
  }
});
