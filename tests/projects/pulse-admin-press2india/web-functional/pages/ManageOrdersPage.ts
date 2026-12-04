/**
 * Manage Orders board (/dashboard/orders/status), per PULSE-UI-MAP.md: stage headers
 * "Received | Inspect | Process | Ready | Delivered", one entry per order, and a row action whose tooltip is
 * "View/Record Payment Invoice". The board is NOT necessarily an HTML/ARIA table (2026-12-02 run: no
 * columnheader roles), so the order's entry is found as the innermost element that contains both the order
 * number and the payment action, and every wait is bounded.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { UI_ORIGIN } from '../../helpers/pulse-config';
import { visibleWithin } from '../../helpers/pulse-ui';

const PAYMENT_ACTION = 'View/Record Payment Invoice';

export class ManageOrdersPage {
  constructor(private readonly page: Page) {}

  /** Opens the board; returns false (instead of failing) when it does not render as expected. */
  async goto(): Promise<boolean> {
    await this.page.goto(`${UI_ORIGIN}/dashboard/orders/status`, { waitUntil: 'domcontentloaded' });
    const ready = this.page
      .getByRole('heading', { name: /^Manage Orders?$/i })
      .or(this.page.getByRole('columnheader', { name: /Pulse Order No\./i }));
    return visibleWithin(ready, 20_000);
  }

  private paymentButton(scope: Page | Locator): Locator {
    return scope.getByRole('button', { name: PAYMENT_ACTION }).or(scope.getByLabel(PAYMENT_ACTION));
  }

  /** The order's entry on the board (table row, card or list item), found via its order number. */
  async row(orderNumber: string): Promise<Locator> {
    const search = this.page.getByPlaceholder(/search/i).first();
    if (await visibleWithin(search, 3_000)) await search.fill(orderNumber);
    const entry = this.page
      .locator('[role="row"], tr, li, [class*="Card"], [class*="row"], div')
      .filter({ hasText: orderNumber })
      .filter({ has: this.paymentButton(this.page) })
      .last(); // innermost match: the order's own entry, not the whole board
    await expect(entry, `order ${orderNumber} on Manage Orders`).toBeVisible({ timeout: 20_000 });
    return entry;
  }

  /** Clicks the order's "Inspect" stage cell (opens the inspection screen for its first item). */
  async openInspection(orderNumber: string): Promise<void> {
    const row = await this.row(orderNumber);
    const headers = await this.page.getByRole('columnheader').allInnerTexts();
    const col = headers.findIndex((h) => /^\s*Inspect/i.test(h));
    const target = col >= 0
      ? row.getByRole('cell').nth(col)
      : row.getByRole('button', { name: /^Inspect/i }).or(row.getByRole('link', { name: /^Inspect/i })).first();
    await target.click({ timeout: 10_000 });
    await expect(this.page).toHaveURL(/\/dashboard\/orders\/inspection/, { timeout: 20_000 });
  }

  /** Opens the invoice / payment dialog from the order's row action ("View/Record Payment Invoice"). */
  async openPaymentDialog(orderNumber: string): Promise<Locator> {
    const row = await this.row(orderNumber);
    await this.paymentButton(row).first().click({ timeout: 10_000 });
    const dialog = this.page.getByRole('dialog').filter({ hasText: /Amount Received|Generate Invoice|Record Payment|Invoice/ }).first();
    await expect(dialog, 'invoice / payment dialog').toBeVisible({ timeout: 15_000 });
    return dialog;
  }
}
