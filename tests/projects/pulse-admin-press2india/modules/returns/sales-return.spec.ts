/** Module: sales return / credit note on a delivered, paid order (refund to wallet). */
import { test } from '../../helpers/pulse-fixtures';
import { ensureShiftOpen, payAndHandover, readyOrder, salesReturn } from '../../helpers/modules';

test('ORD-SALES-RETURN return one item of a delivered order, refund to wallet', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await readyOrder(ctx, 2);
  await payAndHandover(ctx, 'cash');
  await salesReturn(ctx, { count: 1, refundMethod: 'wallet' });
});
