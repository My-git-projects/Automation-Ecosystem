/** Module: invoice + payment (INV-001 / INV-002) - one test per payment mode, plus a partial payment. */
import { test } from '../../helpers/pulse-fixtures';
import { ensureShiftOpen, generateInvoice, pay, readyOrder, walletTopUp } from '../../helpers/modules';

for (const mode of ['cash', 'upi', 'card'] as const) {
  test(`INV-001-${mode.toUpperCase()} pay the full invoice by ${mode}`, async ({ ctx }) => {
    await ensureShiftOpen(ctx);
    await readyOrder(ctx, 1);
    await generateInvoice(ctx);
    await pay(ctx, mode, 'full');
  });
}

test('INV-001-WALLET pay the full invoice from the wallet (top-up first if needed)', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await readyOrder(ctx, 1);
  await generateInvoice(ctx);
  const due = await ctx.api.balanceDue(ctx.order!.id);
  const balance = await ctx.api.walletBalance(ctx.customer.id);
  if (balance < due) await walletTopUp(ctx, Math.ceil(due - balance) + 10, 'cash');
  await pay(ctx, 'wallet', 'full');
});

test('INV-002-PARTIAL pay half by UPI, the rest in cash', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await readyOrder(ctx, 2);
  await generateInvoice(ctx);
  await pay(ctx, 'upi', 'half');
  await pay(ctx, 'cash', 'full');
});
