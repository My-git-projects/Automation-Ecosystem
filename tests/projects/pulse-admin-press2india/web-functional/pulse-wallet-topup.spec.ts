/**
 * WALL-TOP-01: top up an existing customer's wallet through the visible Admin UI.
 *
 * Each payment method creates a real wallet ledger entry. This regression is opt-in:
 * set PULSE_ENABLE_WALLET_TOPUP_TESTS=true only for an approved non-production account.
 * It requires an open shift for the configured store and never closes a shift.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test, expect } from '../helpers/pulse-fixtures';
import { PROJECT_DIR, getAdminCredentials, parseCsv } from '../helpers/pulse-config';
import type { TopupMode } from '../helpers/pulse-api';
import { AppShell } from './pages/AppShell';
import { LoginPage } from './pages/LoginPage';
import { recordCase } from '../helpers/pulse-reporting';

const ENABLED = /^(1|true|yes)$/i.test(process.env.PULSE_ENABLE_WALLET_TOPUP_TESTS ?? '');
const CUSTOMER_FILE = process.env.PULSE_WALLET_CUSTOMERS_CSV ?? path.join(
  PROJECT_DIR,
  'test-data',
  'private',
  'baseline-customers-phone.csv',
);

// The search value is private customer data. Do not put it into an automatic browser trace.
test.use({ trace: 'off' });

const PAYMENT_METHODS: ReadonlyArray<{ mode: TopupMode; label: RegExp }> = [
  { mode: 'cash', label: /^cash$/i },
  { mode: 'upi', label: /^upi$/i },
  { mode: 'card', label: /^card$/i },
  { mode: 'net_banking', label: /^(net\s?banking|bank)$/i },
];

async function clickFirstVisible(candidates: import('@playwright/test').Locator[]): Promise<void> {
  for (const candidate of candidates) {
    const count = await candidate.count();
    for (let i = 0; i < count; i++) {
      const item = candidate.nth(i);
      if (await item.isVisible()) {
        await item.click();
        return;
      }
    }
  }
  throw new Error('Could not find the expected visible control. Check the wallet screen labels.');
}

function readBaselinePhone(): string {
  if (!fs.existsSync(CUSTOMER_FILE)) throw new Error(`Wallet customer file not found: ${CUSTOMER_FILE}`);
  const rows = parseCsv(fs.readFileSync(CUSTOMER_FILE, 'utf8'));
  if (rows.length < 2) throw new Error('The wallet customer file must contain a header and at least one customer.');
  const phoneColumn = rows[0].findIndex((value) => /phone|mobile|contact/i.test(value));
  if (phoneColumn < 0) throw new Error('The wallet customer file needs a phone, mobile, or contact column.');
  const phone = rows.slice(1).map((row) => row[phoneColumn]?.trim()).find(Boolean);
  if (!phone) throw new Error('No customer phone was found in the wallet customer file.');
  return phone;
}

function minimumFromText(text: string): number | undefined {
  const match = text.match(/min(?:imum)?[^\d]{0,40}(\d[\d,]*(?:\.\d{1,2})?)/i);
  if (!match) return undefined;
  const value = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(value) ? value : undefined;
}

async function choosePaymentMethod(
  page: import('@playwright/test').Page,
  dialog: import('@playwright/test').Locator,
  method: (typeof PAYMENT_METHODS)[number],
): Promise<void> {
  const radio = dialog.getByRole('radio', { name: method.label });
  if (await radio.count()) {
    await radio.first().check();
    return;
  }

  const combo = dialog.getByRole('combobox', { name: /payment method/i });
  if (await combo.count()) {
    await combo.first().click();
    await page.getByRole('option', { name: method.label }).click();
    return;
  }

  await clickFirstVisible([
    dialog.getByRole('button', { name: method.label }),
    dialog.getByText(method.label),
  ]);
}

test.describe('Pressto wallet top-up (WALL-TOP-01)', () => {
  test.skip(!ENABLED, 'Wallet top-ups create financial ledger entries. Set PULSE_ENABLE_WALLET_TOPUP_TESTS=true to run against approved test data.');
  test.describe.configure({ mode: 'serial' });

  for (const method of PAYMENT_METHODS) {
    test(`WALL-TOP-01 top up the baseline customer by ${method.mode}`, async ({ page, api, storeId }) => {
      test.setTimeout(120_000);

      const stores = await api.json<Array<{ id: string; name?: string }>>(await api.stores(), 'GET /stores');
      const store = stores.find((item) => item.id === storeId);
      expect(store?.name?.toLowerCase(), 'configured store must be Panvel').toContain('panvel');
      const shift = await api.json<{ shift: { id: string; status: string } | null }>(
        await api.activeShift(storeId),
        'GET /shifts/active',
      );
      expect(shift.shift?.status, 'open the Panvel shift before running this case').toBe('open');

      const phone = readBaselinePhone();
      const customers = await api.json<Array<{ id: string }>>(
        await api.searchCustomers(phone),
        'GET /customers?search=<baseline phone>',
      );
      const customerId = customers[0]?.id;
      expect(customerId, 'baseline phone resolves to an existing customer').toBeTruthy();
      const balanceBefore = await api.walletBalance(customerId!);

      const credentials = await getAdminCredentials();
      const login = new LoginPage(page);
      await login.goto();
      const { response } = await login.loginAndCapture(credentials.email, credentials.password);
      expect(response.status(), 'Admin UI login').toBe(200);
      await login.expectLoggedIn();

      // Follow the tester-provided path: Dashboard > Wallet > Wallet Top Up.
      await clickFirstVisible([
        page.getByRole('link', { name: /^wallet$/i }),
        page.getByRole('button', { name: /^wallet$/i }),
        page.getByText(/^wallet$/i),
      ]);
      await clickFirstVisible([
        page.getByRole('link', { name: /wallet\s*top\s*up/i }),
        page.getByRole('button', { name: /wallet\s*top\s*up/i }),
        page.getByText(/wallet\s*top\s*up/i),
      ]);

      const search = page.getByRole('textbox', { name: /search/i }).first();
      await search.fill(phone);
      const result = page.getByRole('option').first();
      await expect(result, 'matching customer appears in search results').toBeVisible();
      await result.click();
      await clickFirstVisible([
        page.getByRole('button', { name: /top\s*up\s*wallet/i }),
        page.getByRole('link', { name: /top\s*up\s*wallet/i }),
        page.getByText(/top\s*up\s*wallet/i),
      ]);

      const topUpDialog = page.getByRole('dialog').last();
      await expect(topUpDialog).toBeVisible();
      const dialogText = await topUpDialog.innerText();
      const minFromUi = minimumFromText(dialogText);
      const minFromConfig = Number(process.env.PULSE_WALLET_MIN_TOPUP_AMOUNT);
      const minimum = Number.isFinite(minFromConfig) && process.env.PULSE_WALLET_MIN_TOPUP_AMOUNT
        ? minFromConfig
        : (minFromUi ?? 500);

      const configuredAmount = Number(process.env.PULSE_WALLET_TOPUP_AMOUNT);
      const amount = Number.isFinite(configuredAmount) && process.env.PULSE_WALLET_TOPUP_AMOUNT
        ? configuredAmount
        : Number((minimum! + Math.max(1, minimum! * 0.1)).toFixed(2));
      expect(amount, 'top-up amount must exceed the configured minimum').toBeGreaterThan(minimum!);

      const amountField = topUpDialog.getByRole('textbox', { name: /amount/i })
        .or(topUpDialog.locator('input[type="number"]'))
        .first();
      await amountField.fill(String(amount));
      await choosePaymentMethod(page, topUpDialog, method);
      await clickFirstVisible([
        topUpDialog.getByRole('button', { name: /add\s*top\s*up/i }),
        topUpDialog.getByRole('button', { name: /add\s*topup/i }),
      ]);

      const confirmDialog = page.getByRole('dialog').last();
      await expect(confirmDialog).toBeVisible();
      await clickFirstVisible([
        confirmDialog.getByRole('button', { name: /confirm\s*recharge/i }),
        confirmDialog.getByRole('button', { name: /^confirm$/i }),
      ]);

      const receipt = page.getByRole('dialog').last();
      await expect(receipt, 'recharge receipt opens').toBeVisible();
      await expect(receipt).toContainText(/receipt|recharge|top\s*up|success/i);

      const balanceAfter = await api.walletBalance(customerId!);
      expect(balanceAfter, 'wallet balance reflects the credited amount').toBeCloseTo(balanceBefore + amount, 2);
      await recordCase({
        caseId: `WALL-TOP-01-${method.mode.toUpperCase()}`,
        inputFields: { customer: 'baseline phone file, first row', store: 'Panvel', amount, paymentMethod: method.mode },
        expected: `Receipt shown and wallet balance increases by ${amount}`,
        observed: `Receipt shown; wallet balance changed from ${balanceBefore} to ${balanceAfter}`,
      });

      await clickFirstVisible([
        receipt.getByRole('button', { name: /close/i }),
        receipt.getByLabel(/close/i),
      ]);
      await new AppShell(page).logout();
      await expect(page.getByRole('textbox', { name: /email/i })).toBeVisible({ timeout: 15_000 });
    });
  }
});
