# AGENTS.md — Automation Ecosystem Rules

## 1. Environment & Tooling
- **Root Directory:** `D:\Automation-Ecosystem-clean`
- **Language & Runner:** TypeScript with Playwright Test (`npx playwright test`)
- **Web Automation:** Playwright (`page` fixture) + `playwright` MCP for live DOM inspection
- **Android Automation:** WebdriverIO + Appium (`UiAutomator2` on `http://127.0.0.1:4723`) + `mobile_mcp` for live device inspection
- **Non-Functional Tools:**
  - Web Accessibility & Vitals: `@axe-core/playwright` and `playwright-lighthouse`
  - Load & Performance: Grafana `k6` (and JMeter `.jmx` plans where applicable)
  - Android Vitals: ADB shell (`dumpsys meminfo`, `dumpsys gfxinfo`)

## 2. Folder Structure (Strict)
- `tests/projects/<project-id>/web-functional/*.spec.ts` — Web UI and API functional tests isolated by application (for example `pulse-admin-press2india` and `bdl-fleet-management`).
- `tests/projects/<project-id>/modules/` — Application-specific reusable module tests.
- `tests/projects/<project-id>/scenarios/` — Application-specific end-to-end business scenarios.
- `tests/projects/<project-id>/helpers/` — Application-specific fixtures, API clients, and page helpers.
- `tests/web-functional/*.spec.ts` — Generic framework/browser smoke tests that do not belong to an application project.
- `tests/android-functional/*.spec.ts` — Standalone Android app functional tests
- `tests/e2e-cross-platform/*.spec.ts` — End-to-end scenarios combining Web + Android in a single test lifecycle
- `tests/non-functional/performance/` — k6 load scripts and JMeter test plans
- `tests/non-functional/lighthouse-a11y/` — Core Web Vitals & Axe accessibility audits
- `tests/non-functional/android-vitals/` — ADB CPU, memory, and frame-rate checks
- `shared-state/session.json` — Runtime JSON bridge to pass dynamic IDs, tokens, or OTPs between Web and Android

## 3. Coding & Test Conventions
- **Locators (Web):** Prefer resilient user-facing locators (`getByRole`, `getByLabel`, `getByTestId`) over brittle CSS/XPath selectors.
- **Locators (Android):** Prefer `accessibility id` (`~id`) or `resource-id` over XPath.
- **Cross-Platform Data Passing:** Never hardcode dynamic IDs (e.g., Order IDs, Booking IDs). Capture them from App A, store in a variable (and optionally write to `shared-state/session.json`), and pass directly into App B.
- **No Unsolicited Changes:** Do not alter `playwright.config.ts` or folder paths without noting it in `HANDOFF.md`.
- **Project Isolation:** Run an application suite with its dedicated Playwright project selector (`--project=pulse-admin` or `--project=bdl-fleet-management`) or its project runner; never use a generic browser project to run application-specific tests.

## 4. AI Collaboration & Handoff Protocol
- **On Session Start:** Always read `AGENTS.md` and `HANDOFF.md` before writing or modifying any files.
- **Before Session End / Limit:** Update `HANDOFF.md` with completed tasks, modified file paths, test pass/fail results, and the exact next step.
