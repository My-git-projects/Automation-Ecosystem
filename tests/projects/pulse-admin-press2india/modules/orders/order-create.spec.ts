/** Module: order creation (ORD-001). */
import { test } from '../../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen } from '../../helpers/modules';

test('ORD-001 create a walk-in order', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await createOrder(ctx, { quantity: 2 });
});
