# Automation Ecosystem Rules
- **Root:** `D:\Automation-Ecosystem` (TypeScript + Playwright Test Runner)
- **Web Functional:** `tests/web-functional/*.spec.ts`
- **Android Functional:** `tests/android-functional/*.spec.ts` (uses `webdriverio` + Appium on port `4723`)
- **Cross-Platform E2E:** `tests/e2e-cross-platform/*.spec.ts` (combines Playwright `page` + WebdriverIO Android `driver` in one test)
- **Non-Functional:** `tests/non-functional/performance/` (k6 & JMeter), `lighthouse-a11y/` (Axe/Lighthouse), `android-vitals/` (ADB dumpsys)
- **Shared State:** Store runtime tokens/IDs passed between Web and Android in `shared-state/session.json`.
