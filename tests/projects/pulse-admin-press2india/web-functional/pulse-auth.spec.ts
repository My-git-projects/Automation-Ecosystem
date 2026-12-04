/**
 * Source: JMeter "00 POST /auth/login" (all plans) + login assertions ("Token returned") and the
 * "Login failed" / "No store linked" error branches of the employee and shift plans.
 */
import { test, expect } from '../helpers/pulse-fixtures';
import { LoginPage, LOGIN_MESSAGES } from './pages/LoginPage';
import { getAdminCredentials, RUN_ID } from '../helpers/pulse-config';
import { maskEmail, recordCase, serverMessage } from '../helpers/pulse-reporting';
import { decodeJwt } from '../helpers/pulse-api';

test.describe('Pulse Admin - authentication', () => {
  test('AUTH-01 UI login with valid staging account lands outside /auth', async ({ page }) => {
    const creds = await getAdminCredentials();
    const login = new LoginPage(page);
    await login.goto();
    const { response } = await login.loginAndCapture(creds.email, creds.password);
    const body = (await response.json()) as { token?: string };

    await recordCase({
      caseId: 'AUTH-01',
      inputFields: { email: maskEmail(creds.email), password: '***', credentialSource: creds.source },
      expected: 'HTTP 200 with token; app navigates away from login',
      observed: `HTTP ${response.status()}; token ${body.token ? 'present' : 'missing'}`,
    });
    expect(response.status()).toBe(200);
    expect(body.token, 'token returned').toBeTruthy();
    const claims = decodeJwt(body.token!);
    expect.soft(claims, 'token carries an expiry').toHaveProperty('exp');
    await login.expectLoggedIn();
  });

  test('AUTH-02 UI login with wrong password shows the server error and stays on login', async ({ page }) => {
    const creds = await getAdminCredentials();
    const login = new LoginPage(page);
    await login.goto();
    const { response } = await login.loginAndCapture(creds.email, `wrong-${RUN_ID}`);
    const observed = await serverMessage(response);
    const alert = page.getByRole('alert').first();
    await expect(alert).toBeVisible({ timeout: 10_000 });
    const uiMessage = (await alert.innerText()).trim();

    await recordCase({
      caseId: 'AUTH-02',
      inputFields: { email: maskEmail(creds.email), password: '*** (invalid)' },
      expected: `HTTP 4xx, no token, error alert ("${observed}" or "${LOGIN_MESSAGES.loginFailedFallback}"), still on login`,
      observed: `HTTP ${response.status()} "${observed}"; UI alert: "${uiMessage}"`,
      recovery: 'User re-enters the correct password (form keeps the email, clears the password)',
    });
    expect(response.status()).toBeGreaterThanOrEqual(400);
    expect(response.status()).toBeLessThan(500);
    expect(((await response.json().catch(() => ({}))) as { token?: string }).token).toBeFalsy();
    await login.expectStillOnLogin();
    expect(uiMessage.length, 'error alert has text').toBeGreaterThan(0);
    await expect(login.password, 'password is cleared after a failed login').toHaveValue('');
  });

  for (const c of [
    { id: 'AUTH-03', title: 'empty email and password', email: '', password: '', messages: [LOGIN_MESSAGES.emailRequired, LOGIN_MESSAGES.passwordRequired] },
    { id: 'AUTH-04', title: 'malformed email', email: 'not-an-email', password: 'abcdef1', messages: [LOGIN_MESSAGES.emailInvalid] },
    { id: 'AUTH-07', title: 'password shorter than 6 characters', email: 'qa.user@example.com', password: 'abc', messages: [LOGIN_MESSAGES.passwordTooShort] },
  ]) {
    test(`${c.id} UI login with ${c.title} shows validation and sends no login request`, async ({ page }) => {
      const login = new LoginPage(page);
      await login.goto();
      let loginCalls = 0;
      page.on('request', (r) => { if (r.method() === 'POST' && /\/auth\/login(\?|$)/.test(r.url())) loginCalls++; });
      await login.fill(c.email, c.password);
      await login.submit.click();
      await page.waitForTimeout(1_000);
      const shown = await login.visibleMessages();
      const native = (await login.nativeInvalid(login.email)) || (await login.nativeInvalid(login.password));

      await recordCase({
        caseId: c.id,
        inputFields: { email: c.email || '(empty)', password: c.password ? '***' : '(empty)' },
        expected: `${c.messages.join(' / ')}; no POST /auth/login`,
        observed: `${shown.join(' | ') || (native ? '(browser native validation)' : '(no visible message)')}; login requests: ${loginCalls}`,
      });
      await login.expectStillOnLogin();
      expect(loginCalls, 'validation must block the request').toBe(0);
      if (!native) {
        for (const m of c.messages) await expect(page.getByText(m, { exact: true })).toBeVisible();
      }
    });
  }

  test('AUTH-05 API rejects protected calls without a token', async ({ anonApi, storeId }) => {
    const res = await anonApi.activeShift(storeId);
    await recordCase({
      caseId: 'AUTH-05',
      inputFields: { endpoint: 'GET /shifts/active', authorization: '(none)' },
      expected: 'HTTP 401',
      observed: `HTTP ${res.status()} "${await serverMessage(res)}"`,
    });
    expect(res.status()).toBe(401);
  });

  test('AUTH-06 API rejects a tampered token', async ({ anonApi, pulseSession, storeId }) => {
    const [h, p] = pulseSession.token.split('.');
    const tampered = anonApi.withToken(`${h}.${p}.invalidsignature`);
    const res = await tampered.activeShift(storeId);
    await recordCase({
      caseId: 'AUTH-06',
      inputFields: { endpoint: 'GET /shifts/active', authorization: 'Bearer *** (bad signature)' },
      expected: 'HTTP 401',
      observed: `HTTP ${res.status()}`,
    });
    expect(res.status()).toBe(401);
  });
});
