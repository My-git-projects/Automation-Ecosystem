import { test, expect, Page } from '@playwright/test';

/**
 * BDL Fleet Management - Master Data: create one Client and one Vendor with random data.
 * Skips the login-page checks: signs in once, then goes straight to Master Data.
 *
 *   PowerShell:  $env:BDL_EMAIL="..."; $env:BDL_PASSWORD="..."
 *   Run:         npx playwright test --project=bdl-fleet-management
 *
 * API (verified live):
 *   POST https://bdl.technorthstar.com/api/clients  -> 201 "Client created successfully"  (clientCode CLI-xxxxx)
 *   POST https://bdl.technorthstar.com/api/vendors  -> 201 "Vendor created successfully"  (vendorCode VEN-xxxxx)
 */

const APP_URL = 'https://bdl-frontend-omega.vercel.app';
const API_URL = 'https://bdl.technorthstar.com';
// Credentials come from projects/bdl-fleet-management/project-info.csv; env vars override when set.
const { getSafe: projectInfo } = require('../../../../scripts/project-info');
const EMAIL = process.env.BDL_EMAIL || projectInfo('bdl-fleet-management', 'bdl_email') || '';
const PASSWORD = process.env.BDL_PASSWORD || projectInfo('bdl-fleet-management', 'bdl_password') || '';

const rand = () => Math.random().toString(36).slice(2, 7).toUpperCase();
const randPhone = () => `+2547${Math.floor(10000000 + Math.random() * 89999999)}`;

test.describe.configure({ mode: 'serial' });

let page: Page;

test.beforeAll(async ({ browser }) => {
  test.skip(!EMAIL || !PASSWORD, 'Set BDL_EMAIL and BDL_PASSWORD');
  page = await browser.newPage();
  await page.goto(`${APP_URL}/login`);
  await page.getByRole('textbox', { name: 'Email *' }).fill(EMAIL);
  await page.getByRole('textbox', { name: 'Password *' }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
});

test.afterAll(async () => {
  await page?.close();
});

/** Fields shared by the Client and Vendor forms (required ones only). */
async function fillAddressAndContact(p: Page, city: string, contact: string) {
  await p.getByRole('combobox', { name: 'Sales Person *' }).selectOption({ index: 1 });
  // Status * defaults to Active, Address Type * defaults to Primary
  await p.getByRole('textbox', { name: 'City / Town / Village *' }).fill(city);
  await p.getByRole('textbox', { name: 'Country *' }).fill('KE');
  await p.getByRole('textbox', { name: 'Contact Name *' }).fill(contact);
  await p.getByRole('textbox', { name: 'Phone *' }).fill(randPhone());
}

test('create a client with random data', async () => {
  const id = rand();
  const name = `QA Client ${id}`;

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Clients' }).click();
  await expect(page).toHaveURL(/\/clients$/);
  await page.getByRole('button', { name: 'Add Client' }).click();
  await expect(page).toHaveURL(/\/clients\/new$/);

  await page.getByRole('textbox', { name: 'Client Name *' }).fill(name);
  await page.getByRole('textbox', { name: 'Industry *' }).fill('Logistics');
  await page.getByRole('textbox', { name: 'Client Type *' }).fill('Corporate');
  await fillAddressAndContact(page, 'Nairobi', `QA Contact ${id}`);

  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${API_URL}/api/clients` && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Create Client' }).click(),
  ]);

  expect(response.status()).toBe(201);
  const body = await response.json();
  expect(body).toMatchObject({
    success: true,
    message: 'Client created successfully',
    data: { name, industry: 'Logistics', clientType: 'Corporate', status: 'active' },
  });
  expect(body.data.clientCode).toMatch(/^CLI-\d{5}$/);
  await expect(page).toHaveURL(new RegExp(`/clients/${body.data.id}$`));
});

test('create a vendor with random data', async () => {
  const id = rand();
  const name = `QA Vendor ${id}`;

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Vendors' }).click();
  await expect(page).toHaveURL(/\/vendors$/);
  await page.getByRole('button', { name: /Add Vendor/i }).click();
  await expect(page).toHaveURL(/\/vendors\/new$/);

  await page.getByRole('textbox', { name: 'Vendor Name *' }).fill(name);
  await page.getByRole('textbox', { name: 'Category *' }).fill('Fuel');
  await fillAddressAndContact(page, 'Mombasa', `QA Vendor Contact ${id}`);

  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${API_URL}/api/vendors` && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Create Vendor' }).click(),
  ]);

  expect(response.status()).toBe(201);
  const body = await response.json();
  expect(body).toMatchObject({
    success: true,
    message: 'Vendor created successfully',
    data: { name },
  });
  expect(body.data.vendorCode).toMatch(/^VEN-\d{5}$/);
  await expect(page).toHaveURL(new RegExp(`/vendors/${body.data.id}$`));
});
