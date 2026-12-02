/** Module: processing to ready (ORD-005). */
import { test } from '../../helpers/pulse-fixtures';
import { createOrder, ensureShiftOpen, inspect, processToReady } from '../../helpers/modules';

test('ORD-005 process every garment to ready (scan each tag)', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await createOrder(ctx, { quantity: 2 });
  await inspect(ctx);
  await processToReady(ctx);
});
