import { defineConfig, devices } from '@playwright/test';

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// import dotenv from 'dotenv';
// import path from 'path';
// dotenv.config({ path: path.resolve(__dirname, '.env') });

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: './tests',
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [
    ['list'],
    ['html'],
    ['json', { outputFile: 'reports/latest-run.json' }],
  ],
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('')`. */
    // baseURL: 'http://localhost:3000',

    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      testIgnore: ['**/android-functional/**', '**/e2e-cross-platform/**', '**/projects/**'],
      use: { ...devices['Desktop Chrome'] },
    },

    {
      name: 'firefox',
      testIgnore: ['**/android-functional/**', '**/e2e-cross-platform/**', '**/projects/**'],
      use: { ...devices['Desktop Firefox'] },
    },

    {
      name: 'webkit',
      testIgnore: ['**/android-functional/**', '**/e2e-cross-platform/**', '**/projects/**'],
      use: { ...devices['Desktop Safari'] },
    },

    /* Application suites are isolated so a project run cannot collect another project's tests. */
    {
      name: 'pulse-admin',
      testMatch: '**/projects/pulse-admin-press2india/**/*.spec.ts',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'bdl-fleet-management',
      testMatch: '**/projects/bdl-fleet-management/**/*.spec.ts',
      use: { ...devices['Desktop Chrome'] },
    },

    /* Dashboard projects: Android-USB and E2E-Sync platforms (see AGENTS.md folder structure). */
    {
      name: 'android-usb',
      testMatch: '**/android-functional/**/*.spec.ts',
    },
    {
      name: 'e2e-sync',
      testMatch: '**/e2e-cross-platform/**/*.spec.ts',
    },

    /* Test against mobile viewports. */
    // {
    //   name: 'Mobile Chrome',
    //   use: { ...devices['Pixel 5'] },
    // },
    // {
    //   name: 'Mobile Safari',
    //   use: { ...devices['iPhone 12'] },
    // },

    /* Test against branded browsers. */
    // {
    //   name: 'Microsoft Edge',
    //   use: { ...devices['Desktop Edge'], channel: 'msedge' },
    // },
    // {
    //   name: 'Google Chrome',
    //   use: { ...devices['Desktop Chrome'], channel: 'chrome' },
    // },
  ],

  /* Run your local dev server before starting the tests */
  // webServer: {
  //   command: 'npm run start',
  //   url: 'http://localhost:3000',
  //   reuseExistingServer: !process.env.CI,
  // },
});
