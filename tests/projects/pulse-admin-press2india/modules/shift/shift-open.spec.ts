/** Module: shift. Opens the store's shift when none is open (store comes from the store-based login). */
import { test } from '../../helpers/pulse-fixtures';
import { ensureShiftOpen } from '../../helpers/modules';

test('SHIFT-OPEN store has an open shift (opens one if needed)', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
});
