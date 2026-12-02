import { test, expect } from '@playwright/test';

test('example.com uses the Example Domain title', async ({ page, browserName }) => {
  test.skip(
    browserName === 'webkit' && process.platform === 'win32',
    'WebKit on Windows ignores the Windows certificate store, so HTTPS interception (antivirus/proxy) fails certificate validation.'
  );
  await page.goto('https://example.com');
  await expect(page).toHaveTitle('Example Domain');
});