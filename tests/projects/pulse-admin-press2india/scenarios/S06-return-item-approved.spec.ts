/**
 * Scenario S06: Return one item during inspection (approved); the rest is processed, paid and handed over.
 * Built only from modules (tests/helpers/modules); each module step is its own dashboard case "S06:<case>".
 */
import { test } from '../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen, inspect, payAndHandover, processToReady, requestItemReturn, saveContext } from '../helpers/modules';

test.describe.configure({ mode: 'serial' });

test('S06 Return one item during inspection (approved); the rest is processed, paid and handed over', async ({ ctx }) => {
  test.setTimeout(240_000);
  ctx.scenarioId = 'S06';
  try {
    await ensureShiftOpen(ctx);
    await createOrder(ctx, { quantity: 2 });
    await inspect(ctx);
    await requestItemReturn(ctx, { count: 1, approve: true });
    ctx.garments = ctx.garments.slice(1); // the returned garment leaves the normal flow
    await processToReady(ctx);
    await payAndHandover(ctx, 'cash');
  } finally {
    saveContext(ctx, 'S06-return-item-approved'); // ids only - lets a later run continue this scenario
  }
});
