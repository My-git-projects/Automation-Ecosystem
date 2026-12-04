/**
 * Scan Item screen. The app's scan box ("Scan with barcode gun or type tag", "Search / Scan Item Tag")
 * loads an item when a tag is typed and Enter is pressed (a barcode gun sends Enter).
 *
 * Rejection handling (requested after a rejected scan): tags are taken from the order's Items column in the
 * order shown and scanned one after another. A rejected tag is recorded with the app's message and the next
 * tag is scanned; nothing is retried blindly.
 *
 * Screen: PULSE_SCAN_ROUTE (default /dashboard/orders/summary). Falls back to ?scan=<tag> if no scan box.
 */
import { expect, type Page } from '@playwright/test';
import { UI_ORIGIN } from '../../helpers/pulse-config';
import { visibleWithin } from '../../helpers/pulse-ui';

export interface ScanResult { tag: string; accepted: boolean; message: string }

export const SCAN_ROUTE = process.env.PULSE_SCAN_ROUTE ?? '/dashboard/orders/summary';

export class ScanItemPage {
  constructor(private readonly page: Page) {}

  private scanBox() {
    return this.page
      .getByPlaceholder(/Scan with barcode gun or type tag|Search \/ Scan Item Tag|Scan item tag/i)
      .or(this.page.getByLabel(/Scan item tag|Search \/ Scan Item Tag/i))
      .first();
  }

  async open(): Promise<void> {
    await this.page.goto(`${UI_ORIGIN}${SCAN_ROUTE}`, { waitUntil: 'domcontentloaded' });
  }

  /** Scans one tag and reports whether the app accepted it (item loaded, no error). */
  async scan(tag: string, orderNumber?: string): Promise<ScanResult> {
    const box = this.scanBox();
    if (await visibleWithin(box, 10_000)) {
      await box.fill('');
      await box.fill(tag);
      await box.press('Enter');
    } else {
      await this.page.goto(`${UI_ORIGIN}${SCAN_ROUTE}?scan=${encodeURIComponent(tag)}`, { waitUntil: 'domcontentloaded' });
    }
    await this.page.waitForLoadState('networkidle').catch(() => undefined);

    const error = this.page
      .locator('[role="alert"], .notistack-SnackbarContainer, .MuiAlert-standardError, .MuiAlert-filledError')
      .filter({ hasText: /not found|invalid|reject|cannot|can't|error|does not|already|belongs/i })
      .first();
    if (await visibleWithin(error, 2_000)) {
      return { tag, accepted: false, message: (await error.innerText()).trim().slice(0, 200) };
    }
    // The tag shown outside the scan box itself means the item was loaded.
    const shown = this.page.getByText(tag, { exact: false }).filter({ hasNot: this.page.locator('input') });
    const loaded =
      (await visibleWithin(shown.first(), 5_000)) ||
      (!!orderNumber && (await this.page.getByText(orderNumber).first().isVisible().catch(() => false)));
    return { tag, accepted: loaded, message: loaded ? 'item loaded' : 'no item shown and no error message' };
  }

  /** Scans tags one by one, in the given order; a rejected tag does not stop the next one. */
  async scanSequentially(tags: string[], orderNumber?: string): Promise<ScanResult[]> {
    const results: ScanResult[] = [];
    await this.open();
    for (const tag of tags) results.push(await this.scan(tag, orderNumber));
    return results;
  }
}

export function summarizeScans(results: ScanResult[]): string {
  return results.map((r) => `${r.tag}: ${r.accepted ? 'accepted' : `rejected (${r.message})`}`).join('; ');
}

export function expectAtLeastOneAccepted(results: ScanResult[]): void {
  expect(results.length, 'tags found in the Items column').toBeGreaterThan(0);
  expect(results.some((r) => r.accepted), `scan results: ${summarizeScans(results)}`).toBe(true);
}
