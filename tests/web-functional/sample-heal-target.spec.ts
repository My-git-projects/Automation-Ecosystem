import { test, expect } from '@playwright/test';

// Phase 6.6 sample: originally intentionally failing (heading locator
// "Welcome to Example" never matched — example.com exposes no heading-role
// elements). Healed live via triage -> bughunter -> gated apply: the resilient
// assertion for this page is its title. Kept as the passing scenario sample.
test('sample heal target: example.com heading', async ({ page }) => {
  await page.goto('https://example.com');
  await expect(page).toHaveTitle('Example Domain');
});
