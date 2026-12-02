/** Module: return an item (Request Item Return -> manager approval). */
import { test } from '../../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen, inspect, requestItemReturn } from '../../helpers/modules';

test('ORD-RETURN-REQUEST raise a return request for one garment', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await createOrder(ctx, { quantity: 2 });
  await inspect(ctx);
  await requestItemReturn(ctx, { count: 1 });
});

test('ORD-RETURN-APPROVED raise and approve a return request', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await createOrder(ctx, { quantity: 2 });
  await inspect(ctx);
  await requestItemReturn(ctx, { count: 1, approve: true });
});
