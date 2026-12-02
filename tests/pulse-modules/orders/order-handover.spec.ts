/** Module: handover (needs a ready, fully paid order - built from the other modules). */
import { test } from '../../helpers/pulse-fixtures';
import { ensureShiftOpen, payAndHandover, readyOrder } from '../../helpers/modules';

test('ORD-HANDOVER hand a paid, ready order to the customer', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await readyOrder(ctx, 1);
  await payAndHandover(ctx, 'cash');
});
