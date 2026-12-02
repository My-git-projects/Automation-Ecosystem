/**
 * Scenario S03: Split order: parent paid by UPI, sub-order by card, both handed over.
 * Built only from modules (tests/helpers/modules); each module step is its own dashboard case "S03:<case>".
 */
import { test } from '../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen, inspect, payAndHandover, processToReady, saveContext, splitOrder } from '../helpers/modules';

test.describe.configure({ mode: 'serial' });

test('S03 Split order: parent paid by UPI, sub-order by card, both handed over', async ({ ctx }) => {
  test.setTimeout(240_000);
  ctx.scenarioId = 'S03';
  try {
    await ensureShiftOpen(ctx);
    await createOrder(ctx, { quantity: 3 });
    await splitOrder(ctx, 1);
    await inspect(ctx);
    await processToReady(ctx);
    await inspect(ctx, 'subOrder');
    await processToReady(ctx, 'subOrder');
    await payAndHandover(ctx, 'upi');
    await payAndHandover(ctx, 'card', 'subOrder');
  } finally {
    saveContext(ctx, 'S03-split-two-payments'); // ids only - lets a later run continue this scenario
  }
});
