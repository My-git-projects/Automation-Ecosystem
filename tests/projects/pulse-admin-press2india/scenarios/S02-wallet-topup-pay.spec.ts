/**
 * Scenario S02: Wallet top-up, then pay the order from the wallet.
 * Built only from modules (tests/helpers/modules); each module step is its own dashboard case "S02:<case>".
 */
import { test } from '../helpers/pulse-fixtures';
import { ensureShiftOpen, generateInvoice, handover, pay, readyOrder, saveContext, walletTopUp } from '../helpers/modules';

test.describe.configure({ mode: 'serial' });

test('S02 Wallet top-up, then pay the order from the wallet', async ({ ctx }) => {
  test.setTimeout(240_000);
  ctx.scenarioId = 'S02';
  try {
    await ensureShiftOpen(ctx);
    await readyOrder(ctx, 2);
    await generateInvoice(ctx);
    const due = await ctx.api.balanceDue(ctx.order!.id);
    await walletTopUp(ctx, Math.ceil(due) + 10, 'upi');
    await pay(ctx, 'wallet', 'full');
    await handover(ctx);
  } finally {
    saveContext(ctx, 'S02-wallet-topup-pay'); // ids only - lets a later run continue this scenario
  }
});
