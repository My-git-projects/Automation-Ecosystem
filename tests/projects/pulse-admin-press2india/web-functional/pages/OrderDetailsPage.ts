/**
 * Order details (/dashboard/orders/status/{id}) and its dialogs, labels from the staging bundle:
 * items table with an "Inspection" column, "Generate Invoice", payment with "Cash" + "Amount Received"
 * + "Record Payment" / "Collect & Print", "Delivery / Handover" -> "Customer collects from store" ->
 * "Continue to handover" -> "The customer (self)" -> "Confirm handover".
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { UI_ORIGIN } from '../../helpers/pulse-config';
import type { ScanResult } from './ScanItemPage';
import { visibleWithin } from '../../helpers/pulse-ui';

export class OrderDetailsPage {
  constructor(private readonly page: Page) {}

  async goto(orderId: string, orderNumber: string): Promise<void> {
    await this.page.goto(`${UI_ORIGIN}/dashboard/orders/status/${encodeURIComponent(orderId)}`, { waitUntil: 'domcontentloaded' });
    await expect(this.page.getByText(orderNumber).first()).toBeVisible({ timeout: 30_000 });
  }

  /** Clicks the Inspection cell of the first item row (as instructed for the manual run). */
  async inspectFirstItem(): Promise<void> {
    const table = this.page.getByRole('table').filter({ has: this.page.getByRole('columnheader', { name: /Inspection/i }) }).first();
    await expect(table).toBeVisible({ timeout: 30_000 });
    const headers = await table.getByRole('columnheader').allInnerTexts();
    const col = headers.findIndex((h) => /inspection/i.test(h));
    expect(col, 'Inspection column exists').toBeGreaterThanOrEqual(0);
    const firstRow = table.getByRole('row').filter({ has: this.page.getByRole('cell') }).first();
    const cell = firstRow.getByRole('cell').nth(col);
    const button = cell.getByRole('button').first();
    await ((await button.count()) ? button : cell).click();
    // An inspection dialog may open; save it with defaults.
    const dialog = this.page.getByRole('dialog').filter({ hasText: /Inspection/i }).first();
    if (await visibleWithin(dialog, 3_000)) {
      await dialog.getByRole('button', { name: /^(Save|Save Inspection 1|Inspect|Done|Confirm)$/i }).first().click();
      await expect(dialog).toBeHidden({ timeout: 15_000 });
    }
  }

  /**
   * Tag numbers (IT00000211 ...) from the order's items table, in the order the rows are shown.
   * Reads each row of the table that lists items, so tags come out in Items-column order.
   */
  async itemTags(): Promise<string[]> {
    const tagPattern = /\b[A-Z]{2}\d{6,}\b/g;
    await expect(this.page.getByText(/\b[A-Z]{2}\d{6,}\b/).first()).toBeVisible({ timeout: 30_000 });
    const rows = await this.page.getByRole('row').allInnerTexts();
    const fromRows = rows.flatMap((r) => r.match(tagPattern) ?? []);
    const source = fromRows.length ? fromRows : ((await this.page.locator('main').innerText()).match(tagPattern) ?? []);
    return [...new Set(source)];
  }

  private button(name: RegExp): Locator {
    return this.page.getByRole('button', { name }).first();
  }

  /**
   * Generates the invoice when "Generate Invoice" is offered (popup window is auto-closed).
   * Pass the invoice / payment dialog from Manage Orders as `scope` (that is where the UI map shows it).
   */
  async generateInvoiceIfOffered(scope?: Locator): Promise<boolean> {
    const root = scope ?? this.page;
    const gen = root.getByRole('button', { name: 'Generate Invoice' }).first();
    if (!(await gen.isVisible().catch(() => false))) return false;
    await gen.click();
    await expect(gen).toBeHidden({ timeout: 30_000 });
    return true;
  }

  /** Cash + full "Amount Received" + "Record Payment" (receipt popup is auto-closed). */
  async recordCashPayment(amount: number, scope?: Locator): Promise<void> {
    const root = scope ?? this.page;
    const mode = root.getByRole('combobox', { name: 'Mode' }).first();
    if (await mode.isVisible().catch(() => false)) {
      await mode.click();
      await this.page.getByRole('option', { name: 'Cash', exact: true }).click();
    } else {
      await root.getByRole('button', { name: /^Cash$/ }).or(root.getByRole('radio', { name: /^Cash$/ })).first().click();
    }
    await root.getByLabel(/^Amount Received/i).first().fill(amount.toFixed(2));
    await root.getByRole('button', { name: /^(Record Payment|Record & Credit Wallet|Collect & Print)$/ }).first().click();
  }

  /**
   * "Scan item — ready for dispatch" on the order details page (PULSE-UI-MAP.md): type each tag into
   * "Item tag / barcode", press Load (Enter), then "Mark ready" if the app asks. Tags are scanned one after
   * another; a rejected tag is recorded with the app's message (e.g. "Finish this item's processing before
   * marking it ready.") and the next tag is scanned.
   */
  async scanReadyForDispatch(tags: string[]): Promise<ScanResult[]> {
    const results: ScanResult[] = [];
    for (const tag of tags) {
      const modal = await this.openScanModal();
      const box = modal.getByLabel('Item tag / barcode').or(modal.getByPlaceholder('Scan with barcode gun or type tag')).first();
      await box.fill(tag);
      const fastTrack = this.page
        .waitForResponse((r) => r.request().method() === 'POST' && /\/process\/fast-track-ready/.test(r.url()), { timeout: 10_000 })
        .catch(() => null);
      await box.press('Enter');
      const markReady = modal.getByRole('button', { name: /^(Mark ready|Ready for dispatch)$/ }).first();
      if (await visibleWithin(markReady, 3_000) && (await markReady.isEnabled().catch(() => false))) {
        await markReady.click();
      }
      const res = await fastTrack;
      if (res && res.ok()) {
        results.push({ tag, accepted: true, message: 'marked ready' });
      } else {
        const err = modal.getByRole('alert').or(modal.locator('.MuiAlert-standardError, .MuiFormHelperText-root.Mui-error')).first();
        const text = (await err.innerText().catch(() => '')).trim() || (res ? `HTTP ${res.status()}` : 'no ready request sent');
        results.push({ tag, accepted: false, message: text.slice(0, 200) });
      }
      await this.closeScanModal(modal);
    }
    return results;
  }

  private async openScanModal(): Promise<Locator> {
    const modal = this.page.getByRole('dialog').filter({ hasText: 'Scan item — ready for dispatch' }).first();
    if (await modal.isVisible().catch(() => false)) return modal;
    await this.page.getByRole('button', { name: /^(Scan item|Scan item tag|Ready for dispatch|Mark ready)$/ }).first().click();
    await expect(modal, '"Scan item — ready for dispatch" dialog').toBeVisible({ timeout: 15_000 });
    return modal;
  }

  private async closeScanModal(modal: Locator): Promise<void> {
    if (!(await modal.isVisible().catch(() => false))) return;
    const close = modal.getByRole('button', { name: /^(Close|Cancel|Done)$/ }).first();
    if (await close.isVisible().catch(() => false)) await close.click();
    else await this.page.keyboard.press('Escape');
    await expect(modal).toBeHidden({ timeout: 10_000 }).catch(() => undefined);
  }

  /** Delivery / Handover -> customer collects from store -> the customer (self) -> Confirm handover. */
  async handoverToCustomer(): Promise<void> {
    await this.button(/^Delivery \/ Handover$/).click();
    const dlg = this.page.getByRole('dialog').filter({ hasText: /Complete order delivery|Who is collecting/ }).first();
    await expect(dlg).toBeVisible({ timeout: 15_000 });
    const pickup = dlg.getByText('Customer collects from store');
    if (await pickup.isVisible().catch(() => false)) {
      await pickup.click();
      const cont = dlg.getByRole('button', { name: 'Continue to handover' });
      if (await cont.isVisible().catch(() => false)) await cont.click();
    }
    await this.page.getByText('The customer (self)').first().click();
    await this.page.getByRole('button', { name: 'Confirm handover' }).click();
  }
}
