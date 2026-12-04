/**
 * Create Order screen (/dashboard/orders/new). Labels taken from the press2india staging bundle:
 * "Store" / "Search stores", "Search customer (F2) — mobile, name, ID or order", "Select Service",
 * "Search products…", quantity cell titled "Double-click to edit quantity", button "Submit order".
 */
import { expect, type Locator, type Page, type Response } from '@playwright/test';
import { UI_ORIGIN } from '../../helpers/pulse-config';
import { assertNoShiftClosure, visibleWithin, type InterventionLog } from '../../helpers/pulse-ui';

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Tile/button names carry capacity and a keyboard-shortcut number on this screen. */
const tileName = (text: string) =>
  // Tiles read e.g. "Clean 0/100 · 100 left 1" (daily capacity + shortcut) or "Press 2".
  new RegExp(`^${escapeRegex(text)}(?:\\s+\\d+\\/\\d+\\s*·\\s*\\d+\\s+left)?(?:\\s+\\d+)?$`, 'i');

export class NewOrderPage {
  constructor(private readonly page: Page) {}

  /**
   * Opens Create Order and makes the customer search usable.
   *
   * A fresh browser session has no "operating store" yet, so the screen first shows "No shift open /
   * Open your shift" with an "Operating store" picker (seen in the 2026-12-02 failure snapshot). Choosing a
   * store that already has an open shift lets the screen continue to Create Order. The test never presses
   * "Save & start shift": if the store has no open shift, it stops with a clear message instead.
   */
  async goto(storeName: string, log?: InterventionLog): Promise<void> {
    await this.page.goto(`${UI_ORIGIN}/dashboard/orders/new`, { waitUntil: 'domcontentloaded' });
    const box = this.customerSearch();
    const orderScreen = box.or(this.searchButton()).or(this.expandButton());
    const shiftPanel = this.page.getByRole('heading', { name: 'Open your shift' });
    const shiftClosure = this.page.getByRole('heading', { name: 'Shift Closure' });

    // Wait until the screen has decided which view to show (no fixed sleeps).
    await expect(orderScreen.or(shiftPanel).or(shiftClosure).first()).toBeVisible({ timeout: 30_000 });
    if (await shiftClosure.isVisible().catch(() => false)) await assertNoShiftClosure(this.page);

    let storeChosen = false;
    if (await shiftPanel.isVisible()) {
      const operatingStore = this.page.getByRole('combobox', { name: 'Operating store' });
      await this.pickStoreOption(operatingStore, storeName);
      log?.add('Open your shift panel (no operating store in this session)', `selected operating store ${storeName}`);
      // The store's existing open shift should now be picked up; the shift form must not be submitted.
      if (!(await visibleWithin(orderScreen.first(), 20_000))) {
        const stillShift = await shiftPanel.isVisible().catch(() => false);
        throw new Error(
          stillShift
            ? `"${storeName}" has no open shift in the app (the "Open your shift" form is still shown). ` +
                'This test does not open shifts - open one in the UI (or run the shift test) and retry.'
            : `Create Order did not load after choosing "${storeName}" as operating store.`,
        );
      }
      storeChosen = true;
    }

    // The operating store chosen above IS the order's store. Touching the Create Order store picker again
    // (clearing it) resets the session back to "Open your shift" - seen in the 2026-12-02 14:14 run.
    if (!storeChosen) await this.selectStore(storeName);
    await this.openCustomerSearch();
  }

  /** The customer search INPUT - not the magnifier icon button, which carries the same "Search customer" label. */
  private customerSearch(): Locator {
    return this.page
      .locator('input[placeholder*="Search customer" i], input[aria-label*="Search customer" i]')
      .first();
  }

  private searchButton(): Locator {
    return this.page.getByRole('button', { name: 'Search customer', exact: true }).first();
  }

  private expandButton(): Locator {
    return this.page.getByRole('button', { name: /Expand customer panel/i }).first();
  }

  /**
   * Makes the customer search input usable: expand a collapsed customer panel, click the "Search customer" icon
   * button when the input sits behind it, and finally use the screen's F2 shortcut.
   */
  private async openCustomerSearch(): Promise<void> {
    const box = this.customerSearch();
    if (await box.isVisible().catch(() => false)) return;
    if (await this.expandButton().isVisible().catch(() => false)) await this.expandButton().click();
    if (!(await box.isVisible().catch(() => false)) && (await this.searchButton().isVisible().catch(() => false))) {
      await this.searchButton().click();
    }
    if (!(await visibleWithin(box, 3_000))) await this.page.keyboard.press('F2');
    await expect(box, 'customer search input on Create Order').toBeVisible({ timeout: 15_000 });
  }

  /**
   * Opens a store dropdown, types the name key by key (so the list filters like it does for a person) and picks
   * the option that CONTAINS the name - option labels may carry a store code (e.g. "ST152 - Chandivali").
   * Gives up after 20 s with the visible option labels in the error (store names are not sensitive).
   */
  private async pickStoreOption(combo: Locator, storeName: string): Promise<void> {
    // Bounded waits: if the picker disappears (screen changed), fail in seconds instead of hanging to the test timeout.
    await combo.click({ timeout: 15_000 });
    await combo.fill('', { timeout: 15_000 });
    await combo.pressSequentially(storeName, { delay: 40, timeout: 15_000 });
    const options = this.page.getByRole('option');
    const wanted = options.filter({ hasText: new RegExp(escapeRegex(storeName), 'i') });
    try {
      await expect(wanted.first()).toBeVisible({ timeout: 20_000 });
    } catch {
      const shown = (await options.allInnerTexts()).map((t) => t.trim()).filter(Boolean).slice(0, 15);
      throw new Error(
        `No "${storeName}" option in the store list. Options shown: ${shown.length ? shown.join(' | ') : '(none - list did not open)'}. ` +
          'Set PULSE_STORE_NAME to the exact store name shown in the app.',
      );
    }
    // Prefer an exact label match when several contain the name (e.g. "Chandivali" vs "Chandivali East").
    const exact = options.filter({ hasText: new RegExp(`^${escapeRegex(storeName)}$`, 'i') });
    await ((await exact.count()) ? exact.first() : wanted.first()).click();
  }

  /**
   * Selects the store by name when a store picker is shown and the store is not already selected.
   * "Already selected" means the picker's value CONTAINS the name (labels can carry a code, e.g. "ST152 - Chandivali").
   */
  async selectStore(storeName: string): Promise<void> {
    const picker = this.page.getByLabel(/^Store$/).or(this.page.getByPlaceholder('Search stores')).first();
    if (!(await picker.isVisible().catch(() => false))) return;
    const current = (await picker.inputValue().catch(() => '')).toLowerCase();
    if (current.includes(storeName.toLowerCase())) return;
    await this.pickStoreOption(picker, storeName);
  }

  /**
   * Types the customer search value (sensitive - never logged) and picks the match.
   * Results are shown as buttons ("<name> +91 <phone> · CUST0553" with a nested "Edit customer" button),
   * not as listbox options, so the result is found by the customer ID pattern / search value.
   */
  async selectCustomer(searchValue: string): Promise<void> {
    const box = this.customerSearch();
    await box.click();
    await box.fill(searchValue);
    const digits = searchValue.replace(/\D/g, '');
    const result = this.page
      .getByRole('button')
      .filter({ hasText: /CUST\d+/ })
      .filter({ hasText: digits.length >= 6 ? digits.slice(-6) : searchValue })
      .filter({ hasNotText: /^Edit customer$/ })
      .or(this.page.getByRole('option'))
      .first();
    await expect(result, 'customer search result').toBeVisible({ timeout: 15_000 });
    await result.click({ position: { x: 20, y: 10 } }); // left side: avoids the nested "Edit customer" button
  }

  async selectService(service: string): Promise<void> {
    const tile = this.page.getByRole('button', { name: tileName(service) }).first();
    if (!(await visibleWithin(tile, 20_000))) throw new Error(`Service tile "${service}" not found. ${await this.screenSummary()}`);
    await tile.click({ timeout: 15_000 });
  }

  /**
   * Short, privacy-safe description of what is on screen, for error messages: open dialogs and visible button
   * names (long digit runs such as phone numbers are masked).
   */
  async screenSummary(): Promise<string> {
    const mask = (t: string) => t.replace(/\d{6,}/g, '***').replace(/\s+/g, ' ').trim().slice(0, 60);
    const dialogs = (await this.page.getByRole('dialog').allInnerTexts().catch(() => [])).map((t) => mask(t.split('\n')[0] ?? ''));
    const buttons = (await this.page.getByRole('button').allInnerTexts().catch(() => [])).filter((t) => !/CUST\d+|\+91|,\s*India\b|\d{6}/.test(t)).map(mask).filter(Boolean); // customer cards and addresses are left out
    return `Dialogs open: ${dialogs.length ? dialogs.join(' | ') : 'none'}. Buttons shown: ${[...new Set(buttons)].slice(0, 40).join(' | ')}`;
  }

  /**
   * Adds the product and sets its quantity. UI map: service "Clean" -> family "Shirt & T-shirt" -> item "Shirt"
   * -> quantity input labelled "Quantity for Shirt" (shown after double-clicking the quantity badge).
   */
  async addProduct(product: string, quantity: number, family = process.env.PULSE_PRODUCT_FAMILY ?? 'Shirt & T-shirt'): Promise<void> {
    const familyTile = this.page.getByRole('button', { name: tileName(family) }).or(this.page.getByText(family, { exact: true })).first();
    if (await visibleWithin(familyTile, 5_000)) await familyTile.click();
    else {
      const search = this.page.getByPlaceholder(/^Search products/i).first();
      if (await search.isVisible().catch(() => false)) await search.fill(product);
    }
    const card = this.page.getByRole('button', { name: tileName(product) }).or(this.page.getByText(product, { exact: true })).first();
    await card.click({ timeout: 15_000 }).catch(async (e) => { throw new Error(`Item "${product}" not clickable. ${await this.screenSummary()} (${(e as Error).message.split('\n')[0]})`); });
    // Quantity controls appear on the selected item card: [-] [badge] [+]. The badge is a role="button" whose
    // tooltip "Double-click to edit quantity" is its accessible name (not a title attribute); double-click (or
    // Enter) turns it into the input labelled "Quantity for <item>".
    const qtyInput = this.page.getByLabel(`Quantity for ${product}`, { exact: true });
    if (!(await visibleWithin(qtyInput, 2_000))) {
      const badge = this.page
        .getByRole('button', { name: 'Double-click to edit quantity' })
        .or(this.page.getByTitle('Double-click to edit quantity'))
        .first();
      if (await visibleWithin(badge, 10_000)) {
        await badge.dblclick({ timeout: 10_000 });
        if (!(await visibleWithin(qtyInput, 3_000))) { await badge.focus(); await this.page.keyboard.press('Enter'); }
      }
    }
    if (await visibleWithin(qtyInput, 5_000)) {
      await qtyInput.fill(String(quantity));
      await qtyInput.press('Enter');
      return;
    }
    // Fallback: each click on the item card adds one more unit (the first click already added one).
    for (let n = 1; n < quantity; n++) await card.click({ timeout: 10_000 });
  }

  /** Submits and returns the UI's own POST /orders response. */
  async submit(): Promise<Response> {
    const [res] = await Promise.all([
      this.page.waitForResponse((r) => r.request().method() === 'POST' && /\/orders(\?|$)/.test(r.url()), { timeout: 60_000 }),
      this.page.getByRole('button', { name: 'Submit order' }).click(),
    ]);
    return res;
  }
}
