/** Module: petty cash register entry (FIN-001). */
import { test } from '../../helpers/pulse-fixtures';
import { addPettyCashEntry, ensureShiftOpen } from '../../helpers/modules';

test('FIN-001-PETTY-ENTRY add a petty cash register entry', async ({ ctx }) => {
  await ensureShiftOpen(ctx);
  await addPettyCashEntry(ctx, 10);
});
