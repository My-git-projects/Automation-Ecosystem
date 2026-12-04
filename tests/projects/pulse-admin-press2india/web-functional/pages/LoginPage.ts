/**
 * Pulse Admin login page (/auth/jwt/login), as built in the press2india staging bundle:
 *   field "Email" (input name="username", type=email), field "Password" (with a "toggle password" icon button),
 *   submit button "LAUNCH", server errors in an MUI Alert (role=alert, fallback text "Login failed"),
 *   form validation: "Email is required", "Enter a valid email address", "Password is required",
 *   "Password must be at least 6 characters".
 */
import { expect, test, type Locator, type Page, type Response } from '@playwright/test';
import { PULSE } from '../../helpers/pulse-config';

export const LOGIN_MESSAGES = {
  emailRequired: 'Email is required',
  emailInvalid: 'Enter a valid email address',
  passwordRequired: 'Password is required',
  passwordTooShort: 'Password must be at least 6 characters',
  loginFailedFallback: 'Login failed',
} as const;

export class LoginPage {
  readonly email: Locator;
  readonly password: Locator;
  readonly submit: Locator;

  constructor(private readonly page: Page) {
    this.email = page
      .getByLabel(/^e-?mail/i)
      .or(page.locator('input[name="username"], input[name="email"]'))
      .first();
    this.password = page
      .getByLabel(/^password/i)
      .or(page.locator('input[name="password"]'))
      .first();
    this.submit = page.getByRole('button', { name: /launch|sign ?in|log ?in/i }).first();
  }

  async goto(): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await this.page.goto(PULSE.loginUrl, { waitUntil: 'domcontentloaded' });
        await expect(this.email).toBeVisible({ timeout: 15_000 });
        return;
      } catch (error) {
        if (attempt === 2) {
          const screenshot = await this.page.screenshot({ fullPage: true }).catch(() => undefined);
          if (screenshot) {
            await test.info().attach('login-page-second-attempt-failure', {
              body: screenshot,
              contentType: 'image/png',
            }).catch(() => undefined);
          }
          throw error;
        }
      }
    }
  }

  async fill(email: string, password: string): Promise<void> {
    await this.email.fill(email);
    await this.password.fill(password);
  }

  /** Submits and returns the API response of the UI's own POST /auth/login call. */
  async loginAndCapture(email: string, password: string): Promise<{ response: Response }> {
    await this.fill(email, password);
    const [response] = await Promise.all([
      this.page.waitForResponse((r) => r.request().method() === 'POST' && /\/auth\/(?:jwt\/)?login(?:\?|$)/.test(r.url()), {
        timeout: 30_000,
      }),
      this.submit.click(),
    ]);
    return { response };
  }

  /** Visible validation / error messages near the form (MUI Alert or field helper text). */
  messages(): Locator {
    return this.page.locator('[role="alert"], .MuiAlert-message, .MuiFormHelperText-root.Mui-error');
  }

  /** True when the browser's own constraint validation flags a field (if the form is not noValidate). */
  async nativeInvalid(field: Locator): Promise<boolean> {
    return field.evaluate((el) => !(el as HTMLInputElement).validity.valid);
  }

  async visibleMessages(): Promise<string[]> {
    const texts = await this.messages().allInnerTexts();
    return texts.map((t) => t.trim()).filter(Boolean);
  }

  async expectStillOnLogin(): Promise<void> {
    await expect(this.page).toHaveURL(/\/auth\//);
  }

  async expectLoggedIn(): Promise<void> {
    await expect(this.page).not.toHaveURL(/\/auth\//, { timeout: 30_000 });
  }
}
