/**
 * Scenario S04: Partial payment by UPI, balance in cash, handover.
 * Built only from modules (tests/helpers/modules); each module step is its own dashboard case "S04:<case>".
 */
import { test } from '../helpers/pulse-fixtures';
import { ensureShiftOpen, generateInvoice, handover, pay, readyOrder, saveContext } from '../helpers/modules';

test.describe.configure({ mode: 'serial' });

test('S04 Partial payment by UPI, balance in cash, handover', async ({ ctx }) => {
  test.setTimeout(240_000);
  ctx.scenarioId = 'S04';
  try {
    await ensureShiftOpen(ctx);
    await readyOrder(ctx, 2);
    await generateInvoice(ctx);
    await pay(ctx, 'upi', 'half');
    await pay(ctx, 'cash', 'full');
    await handover(ctx);
  } finally {
    saveContext(ctx, 'S04-partial-upi-cash'); // ids only - lets a later run continue this scenario
  }
});
