/** Module: inspection (ORD-003). The prerequisite order is created by the order module. */
import { test } from '../../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen, inspect } from '../../helpers/modules';

test('ORD-003 inspect every garment of a new order', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await createOrder(ctx, { quantity: 2 });
  await inspect(ctx);
});
