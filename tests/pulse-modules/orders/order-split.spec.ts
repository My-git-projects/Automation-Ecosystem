/** Module: split order (ORD-006). */
import { test, expect } from '../../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen, splitOrder } from '../../helpers/modules';

test('ORD-006 split one garment into a sub-order', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await createOrder(ctx, { quantity: 3 });
  await splitOrder(ctx, 1);
  expect(await ctx.api.listGarments(ctx.order!.id)).toHaveLength(2);
  expect(await ctx.api.listGarments(ctx.subOrder!.id)).toHaveLength(1);
});
