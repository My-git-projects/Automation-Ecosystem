/** Module: wallet top-ups (CUS-002). */
import { test } from '../../helpers/pulse-fixtures';
import { ensureShiftOpen, walletTopUp } from '../../helpers/modules';

for (const mode of ['cash', 'upi'] as const) {
  test(`CUS-002-TOPUP-${mode.toUpperCase()} top up the customer wallet by ${mode}`, async ({ ctx }) => {
    await ensureShiftOpen(ctx);
    await walletTopUp(ctx, 50, mode);
  });
}
