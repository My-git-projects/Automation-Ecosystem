import { test, expect, Page, Response } from '@playwright/test';

/**
 * BDL Fleet Management - login flow (UI + API)
 *
 * Endpoints observed in bdl-frontend-omega.vercel-walkthrough.app.har and confirmed live:
 *   POST https://bdl.technorthstar.com/api/auth/login          -> 200 { success, message, data: { accessToken, user } }
 *                                                              -> 401 { success:false, message:"Invalid email or password", code:"INVALID_CREDENTIALS" }
 *   GET  https://bdl.technorthstar.com/api/admin/users/:id     -> 200 { success, message, data: { id, name, email, isActive, roles[], effectivePermissions[] } }
 *
 * Credentials are NOT hardcoded. Set them before running:
 *   PowerShell:  $env:BDL_EMAIL="..."; $env:BDL_PASSWORD="..."
 *   cmd:         set BDL_EMAIL=... && set BDL_PASSWORD=...
 *
 * The login API is rate limited (RateLimit-Policy: 10;w=60), so the suite runs serially
 * and uses only two login calls in total. Run on one browser at a time, e.g.:
 *   npx playwright test --project=bdl-fleet-management
 */

const APP_URL = 'https://bdl-frontend-omega.vercel.app';
const API_URL = 'https://bdl.technorthstar.com';
const LOGIN_API = `${API_URL}/api/auth/login`;
const USER_API = new RegExp(`^${API_URL.replace(/[.]/g, '\\.')}/api/admin/users/[0-9a-f-]{36}$`);

// Credentials come from projects/bdl-fleet-management/project-info.csv; env vars override when set.
const { getSafe: projectInfo } = require('../../../../scripts/project-info');
const EMAIL = process.env.BDL_EMAIL || projectInfo('bdl-fleet-management', 'bdl_email') || '';
const PASSWORD = process.env.BDL_PASSWORD || projectInfo('bdl-fleet-management', 'bdl_password') || '';

const ui = {
  heading: (page: Page) => page.getByRole('heading', { name: 'Sign in', level: 1 }),
  email: (page: Page) => page.getByRole('textbox', { name: 'Email *' }),
  password: (page: Page) => page.getByRole('textbox', { name: 'Password *' }),
  showPassword: (page: Page) => page.getByRole('button', { name: 'Show password' }),
  signIn: (page: Page) => page.getByRole('button', { name: 'Sign in' }),
  alert: (page: Page) => page.getByRole('alert'),
  // dashboard
  sidebarNav: (page: Page) => page.getByRole('navigation', { name: 'Main' }),
  dashboardHeading: (page: Page) => page.getByRole('heading', { name: 'Dashboard', level: 1 }),
  accountMenu: (page: Page) => page.getByRole('button', { name: 'Account menu' }),
  logout: (page: Page) => page.getByRole('menuitem', { name: 'Log out' }),
};

const isLoginResponse = (r: Response) => r.url() === LOGIN_API && r.request().method() === 'POST';
const isUserResponse = (r: Response) => USER_API.test(r.url()) && r.request().method() === 'GET';

test.describe.configure({ mode: 'serial' });

test.describe('BDL login - UI and API', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`${APP_URL}/login`);
    await expect(ui.heading(page)).toBeVisible();
  });

  test('login page renders its form controls', async ({ page }) => {
    await expect(page).toHaveTitle('BDL Fleet Management');
    await expect(page.getByText('Use your BDL Africa fleet account to continue.')).toBeVisible();
    await expect(page.getByRole('img', { name: 'BDL Africa' })).toBeVisible();
    await expect(ui.email(page)).toHaveAttribute('placeholder', 'you@bdlafrica.co.ke');
    await expect(ui.password(page)).toHaveAttribute('placeholder', 'Password');
    await expect(ui.showPassword(page)).toBeVisible();
    await expect(ui.signIn(page)).toBeEnabled();
  });

  test('show password toggles the field visibility', async ({ page }) => {
    await ui.password(page).fill('SomeSecret1!');
    await expect(ui.password(page)).toHaveAttribute('type', 'password');
    await ui.showPassword(page).click();
    await expect(ui.password(page)).toHaveAttribute('type', 'text');
  });

  test('empty submit shows validation and does not call the API', async ({ page }) => {
    let loginCalls = 0;
    page.on('request', (req) => {
      if (req.url() === LOGIN_API) loginCalls++;
    });

    await ui.signIn(page).click();

    await expect(page.getByText('Enter your email and password.')).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    expect(loginCalls).toBe(0);
  });

  test('invalid credentials -> API 401 INVALID_CREDENTIALS and error shown in UI', async ({ page }) => {
    await ui.email(page).fill('wrong@bdl.local');
    await ui.password(page).fill('WrongPass1!');

    const [response] = await Promise.all([
      page.waitForResponse(isLoginResponse),
      ui.signIn(page).click(),
    ]);

    // API
    expect(response.status()).toBe(401);
    expect(response.headers()['content-type']).toContain('application/json');
    expect(await response.json()).toEqual({
      success: false,
      message: 'Invalid email or password',
      code: 'INVALID_CREDENTIALS',
    });

    // UI
    await expect(ui.alert(page)).toHaveText('Invalid email or password');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.evaluate(() => sessionStorage.getItem('fleet.auth.accessToken'))).resolves.toBeNull();
  });

  test('valid login -> API responses, dashboard UI, then logout', async ({ page }) => {
    test.skip(!EMAIL || !PASSWORD, 'Set BDL_EMAIL and BDL_PASSWORD to run the authenticated flow');

    const userResponsePromise = page.waitForResponse(isUserResponse);

    await ui.email(page).fill(EMAIL);
    await ui.password(page).fill(PASSWORD);
    const [loginResponse] = await Promise.all([
      page.waitForResponse(isLoginResponse),
      ui.signIn(page).click(),
    ]);

    // ---- API: POST /api/auth/login ----
    expect(loginResponse.status()).toBe(200);
    expect(loginResponse.request().postDataJSON()).toEqual({ email: EMAIL, password: PASSWORD });
    const login = await loginResponse.json();
    expect(login).toMatchObject({
      success: true,
      message: 'Login successful',
      data: {
        user: {
          email: EMAIL,
          isActive: true,
          mustChangePassword: false,
        },
      },
    });
    expect(login.data.accessToken).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/); // JWT shape
    expect(login.data.user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof login.data.user.name).toBe('string');

    // ---- API: GET /api/admin/users/:id (fired right after login) ----
    const userResponse = await userResponsePromise;
    expect(userResponse.status()).toBe(200);
    expect(userResponse.url()).toBe(`${API_URL}/api/admin/users/${login.data.user.id}`);
    expect(userResponse.request().headers()['authorization']).toBe(`Bearer ${login.data.accessToken}`);
    const userBody = await userResponse.json();
    expect(userBody).toMatchObject({
      success: true,
      message: 'User retrieved successfully',
      data: {
        id: login.data.user.id,
        email: EMAIL,
        name: login.data.user.name,
        isActive: true,
      },
    });
    expect(Array.isArray(userBody.data.roles)).toBe(true);
    expect(userBody.data.roles.length).toBeGreaterThan(0);
    expect(userBody.data.roles[0]).toEqual(
      expect.objectContaining({ id: expect.any(String), key: expect.any(String), name: expect.any(String), isActive: true }),
    );
    expect(Array.isArray(userBody.data.effectivePermissions)).toBe(true);
    expect(userBody.data.effectivePermissions.length).toBeGreaterThan(0);
    expect(userBody.data.effectivePermissions[0]).toEqual(
      expect.objectContaining({ key: expect.any(String), allowed: expect.any(Boolean), source: expect.any(String) }),
    );
    expect(userBody.data.effectivePermissions.map((p: { key: string }) => p.key)).toContain('dashboard.view');

    // ---- UI: redirected to dashboard ----
    await expect(page).toHaveURL(`${APP_URL}/`);
    await expect(ui.dashboardHeading(page)).toBeVisible();
    await expect(ui.sidebarNav(page)).toBeVisible();
    await expect(ui.sidebarNav(page).getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/');
    await expect(ui.sidebarNav(page).getByRole('link', { name: 'Enquiries' })).toHaveAttribute('href', '/enquiries');
    await expect(page.getByRole('heading', { name: 'Recent Trips', level: 2 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Fleet Status', level: 2 })).toBeVisible();

    // session is kept in sessionStorage (not localStorage)
    const storage = await page.evaluate(() => ({
      session: Object.keys(sessionStorage),
      local: Object.keys(localStorage),
      token: sessionStorage.getItem('fleet.auth.accessToken'),
    }));
    expect(storage.session).toEqual(expect.arrayContaining(['fleet.auth.user', 'fleet.auth.accessToken']));
    expect(storage.local).toHaveLength(0);
    expect(storage.token).toContain(login.data.accessToken);

    // ---- UI: account menu shows the signed-in user, then logout ----
    await ui.accountMenu(page).click();
    await expect(page.getByText(EMAIL, { exact: true })).toBeVisible();
    await expect(ui.logout(page)).toBeVisible();
    await ui.logout(page).click();

    await expect(page).toHaveURL(/\/login$/);
    await expect(ui.heading(page)).toBeVisible();
    const afterLogout = await page.evaluate(() => ({
      session: Object.keys(sessionStorage),
      local: Object.keys(localStorage),
    }));
    expect(afterLogout.session).toHaveLength(0);
    expect(afterLogout.local).toHaveLength(0);
  });

  test('unauthenticated visit to a protected page redirects to login', async ({ page }) => {
    await page.goto(`${APP_URL}/trips`);
    await expect(page).toHaveURL(/\/login/);
    await expect(ui.heading(page)).toBeVisible();
  });
});
