/**
 * Scenario S01: Walk-in order, full cash payment, handover.
 * Built only from modules (tests/helpers/modules); each module step is its own dashboard case "S01:<case>".
 */
import { test } from '../helpers/pulse-fixtures';
import { ensureShiftOpen, payAndHandover, readyOrder, saveContext } from '../helpers/modules';

test.describe.configure({ mode: 'serial' });

test('S01 Walk-in order, full cash payment, handover', async ({ ctx }) => {
  test.setTimeout(240_000);
  ctx.scenarioId = 'S01';
  try {
    await ensureShiftOpen(ctx);
    await readyOrder(ctx, 2);
    await payAndHandover(ctx, 'cash');
  } finally {
    saveContext(ctx, 'S01-walkin-cash'); // ids only - lets a later run continue this scenario
  }
});
