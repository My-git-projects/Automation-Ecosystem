/**
 * Automatic handling of the points that needed a person during the recorded UI run
 * (PULSE-UI-Run-Record.md, 2026-12-02). Every handled interruption is logged so the report shows it.
 *
 *  1. "Customer store is different" dialog        -> click Proceed (as instructed)
 *  2. Print popup window after Submit order        -> close the window
 *  3. "Taffeta labels" screen after Submit order   -> handled explicitly by the order-flow specs
 *  4. Print popup window for invoice / receipt     -> close the window
 *  5. "Hanger or Folded" dialog (if shown)          -> choose Hanger, confirm
 *  6. Logout confirmation                           -> handled in AppShell.logout()
 *
 * Requires Playwright >= 1.42 (page.addLocatorHandler).
 */
import type { BrowserContext, Locator, Page } from '@playwright/test';

/**
 * True if the locator becomes visible within `ms`. Use this instead of `locator.isVisible({ timeout })`:
 * isVisible() never waits (its timeout option is ignored), which made checks fail the instant after a click.
 */
export async function visibleWithin(locator: Locator, ms: number): Promise<boolean> {
  try {
    await locator.first().waitFor({ state: 'visible', timeout: ms });
    return true;
  } catch {
    return false;
  }
}

const SHIFT_CLOSURE_MESSAGE =
  'The store shift from a previous day is still open and the app is showing Shift Closure. Close it in the UI ' +
  '(or run pulse-shift-close-open.spec.ts with PULSE_ENABLE_SHIFT_TESTS=true), then rerun.';

/** Fails quickly when a stale previous-day shift blocks the requested screen. Never closes the shift. */
export async function assertNoShiftClosure(page: Page): Promise<void> {
  const shiftClosure = page.getByRole('heading', { name: 'Shift Closure' });
  if (await visibleWithin(shiftClosure, 2_000)) throw new Error(SHIFT_CLOSURE_MESSAGE);
}

export interface Intervention { at: string; what: string; action: string }

export class InterventionLog {
  readonly items: Intervention[] = [];
  add(what: string, action: string): void {
    this.items.push({ at: new Date().toISOString(), what, action });
  }
  summary(): string {
    return this.items.map((i) => `${i.what} -> ${i.action}`).join('; ') || 'none';
  }
}

/** Closes every popup window the app opens (order receipt, invoice, payment receipt prints). */
export function autoClosePopups(context: BrowserContext, log: InterventionLog): void {
  context.on('page', async (popup) => {
    // The app opens an empty window first and writes the print document into it.
    await popup.waitForLoadState('domcontentloaded').catch(() => undefined);
    const title = (await popup.title().catch(() => '')) || 'print window';
    log.add(`Popup window opened (${title})`, 'closed');
    await popup.close().catch(() => undefined);
  });
}

/** Registers handlers that clear known dialogs whenever they block an action. */
export async function autoHandleDialogs(page: Page, log: InterventionLog): Promise<void> {
  const storeMismatch = page.getByRole('dialog').filter({ hasText: 'Customer store is different' });
  await page.addLocatorHandler(storeMismatch, async () => {
    log.add('Customer store is different', 'Proceed');
    await storeMismatch.getByRole('button', { name: 'Proceed' }).click();
  });

  const hanger = page.getByRole('dialog').filter({ hasText: 'Hanger or Folded' });
  await page.addLocatorHandler(hanger, async () => {
    log.add('Hanger or Folded', 'Hanger');
    await hanger.getByRole('button', { name: /^Hanger$/ }).or(hanger.getByText('Hanger', { exact: true })).first().click();
    await hanger.getByRole('button', { name: /^(Apply|Done|Save|Confirm)$/i }).first().click();
  });
}
