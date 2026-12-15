// WebdriverIO config for the Home Server Capacitor Android app.
// Prerequisites (verified 2026-12-12 on DN2101 / Android 13):
//  1. Appium server running with SDK env, e.g. (PowerShell):
//       $env:ANDROID_HOME="$env:LOCALAPPDATA\Android\Sdk"; $env:ANDROID_SDK_ROOT=$env:ANDROID_HOME
//       appium --address 127.0.0.1 --port 4723 --allow-insecure uiautomator2:chromedriver_allow_any_executable
//     (ANDROID_HOME must be set or session creation fails; ignoreHiddenApiPolicyError
//      is needed because the device shell lacks WRITE_SECURE_SETTINGS.)
//  2. A chromedriver for the device WebView (158.0.8127.92 - NOT a Chrome-for-Testing
//     build, hence allow_any_executable). Downloaded copy lives, gitignored, at
//     tests/android-functional/.chromedriver/x/chromedriver-win64/chromedriver.exe
//     (override with CHROMEDRIVER_PATH). Refresh: download the newest
//     158.0.8127.x win64 zip from storage.googleapis.com/chrome-for-testing-public.
//  3. Runner packages: npx wdio ... needs @wdio/cli + @wdio/mocha-framework in the
//     project (not yet in root package.json - see spec header note).
const path = require('path');

exports.config = {
  runner: 'local',
  hostname: '127.0.0.1',
  port: 4723,
  path: '/',
  specs: ['./home-server-app.spec.cjs'],
  maxInstances: 1,
  capabilities: [{
    platformName: 'Android',
    'appium:automationName': 'UiAutomator2',
    'appium:udid': process.env.ANDROID_UDID || 'AQ5TAUGUYTAA9DFM',
    'appium:appPackage': 'com.family.homeserver',
    'appium:appActivity': '.MainActivity',
    'appium:noReset': true,
    'appium:newCommandTimeout': 300,
    'appium:ignoreHiddenApiPolicyError': true,
    'appium:uiautomator2ServerInstallTimeout': 120000,
    'appium:chromedriverExecutable': process.env.CHROMEDRIVER_PATH ||
      path.resolve(__dirname, '.chromedriver/x/chromedriver-win64/chromedriver.exe'),
  }],
  logLevel: 'warn',
  framework: 'mocha',
  reporters: ['spec'],
  mochaOpts: { ui: 'bdd', timeout: 120000 },
};
