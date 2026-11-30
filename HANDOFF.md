# HANDOFF.md — Live Progress & Session State

## Last Updated
- **Date:** November 30, 2026
- **Last Active Agent:** Claude (filesystem MCP only; no shell, so git / check-status.ps1 / tests were NOT run by Claude)

## Phase Summary
- **Phase 1 (functional automation + analytics dashboard): COMPLETE as of this snapshot.**
- **Phase 2A (local assistant chatbox, `assistant/`): starting on branch `dev-p2`.**

## Phase 1 — What Exists

### Test suites (Playwright Test, TypeScript)
| Spec | Project / module | State |
|---|---|---|
| `tests/bdl-login.spec.ts` | BDL Fleet Management — sign in and access | Runs; passing in last recorded run |
| `tests/bdl-masters.spec.ts` | BDL Fleet Management — client and vendor records | Runs; passing in last recorded run |
| `tests/web-functional/smoke-check.spec.ts` | Automation Ecosystem — example.com heading | **Failing** in last recorded run (see baseline) |
| `tests/example.spec.ts` | Automation Ecosystem — sample smoke | Counted in the project's 3 tests per browser (2 passed, 1 failed overall; the failure is smoke-check) |
| `tests/android-functional/` | Android (WebdriverIO + Appium :4723) | Folder empty; project `android-usb` configured |
| `tests/e2e-cross-platform/` | Web + Android sync | Folder empty; project `e2e-sync` configured; `web-android-sync.spec.ts` not yet written |
| `tests/non-functional/*` | performance / lighthouse-a11y / android-vitals | Folders exist; no specs yet |

BDL credentials are read from `projects/bdl-fleet-management/project-info.csv` (gitignored); `BDL_EMAIL` / `BDL_PASSWORD` env vars override.

### Dashboard (local Test Analytics Dashboard)
- Files: `dashboard/index.html`, `app.js`, `styles.css`, `data/catalog.json`, `data/history.json`; adapter `scripts/update-dashboard.js`.
- Features: dark mode + atom logo, greeting/date-time, project picker, functional/non-functional/both filter, module + iteration filters, case search, pass/fail/needs-review summaries, run and retest timelines, raised concerns, per-module evidence.
- Run: `npm run test:report` (ingest `reports/latest-run.json`) then `npm run dashboard` -> http://localhost:3000.
- Ingest has been run at least once (`lastRun` in `shared-state/STATUS.json`, updatedAt 2026-11-29T13:57:30Z).
- **Still unconfirmed:** visual/interaction review of the dashboard in a browser.
- `dashboard/data/history.json` still contains seed sample runs; reset to `[]` once real history is wanted.

### Active baseline (last recorded run, 2026-11-29, chromium / firefox / webkit)
- BDL Fleet Management: 8 tests per browser -> 5 passed, 0 failed, 3 skipped (all three browsers).
- Automation Ecosystem: 3 tests per browser -> 2 passed, 1 failed.
  - chromium + firefox: `smoke-check.spec.ts` — `getByRole('heading', { name: 'Example Domain' })` not found within 5000 ms (live MCP DOM also showed no h1).
  - webkit: `smoke-check.spec.ts` — `page.goto` SSL peer certificate error on https://example.com (environment/cert issue, not an assertion).
- Totals: 33 tests -> 21 passed, 3 failed, 9 skipped. The 3 failures are all the same smoke-check spec.
- Source of truth: `shared-state/STATUS.json` -> `lastRun`, and `reports/latest-run.json`.

### Infrastructure notes
- Mobile MCP: 0 local Android devices connected at last check. Appium must be running on :4723 for Android specs.
- Free-tier rule: AI writes/edits specs through MCP; the user runs `npx playwright test` in PowerShell and pastes logs back on failure.
- `test:run` uses a single `&` (cmd.exe semantics) so the dashboard parser runs even when tests fail; may differ in Git Bash.
- Dashboard platform is derived from project name (android/adb/mobile = Android-USB, e2e/sync = E2E-Sync, else Web). `npx serve` downloads on first use.

## Config / Structure Changes Already Made (per AGENTS.md rule)
- `playwright.config.ts`: reporters = list + html + json (`reports/latest-run.json`); added projects `android-usb`, `e2e-sync`; `testIgnore` for android-functional / e2e-cross-platform on chromium/firefox/webkit.
- `package.json`: scripts `test:run`, `test:report`, `dashboard`. (There are NO `test:web` / `test:android` / `test:e2e` npm scripts; those names are only suite keys for the Phase 2A assistant.)
- `.gitignore`: credential CSVs and `har/` contents ignored; `ollama/models/` ignored.
- `projects/**` registry + `scripts/project-info.js`; BDL `.har` and `test-data-log.csv` moved under `projects/bdl-fleet-management/`.
- `CHANGELOG.md`, `MILESTONE-DASHBOARD-UPDATE.md` document the dashboard work.

## Next Steps
- [ ] User: run `git status` and `.\check-status.ps1`, commit this Phase 1 snapshot, then create branch `dev-p2` (commands given in chat).
- [ ] Phase 2A: build the `assistant/` scaffold on `dev-p2` (in progress; see next HANDOFF update).
- [ ] Decide on the smoke-check failure (heading assertion vs. example.com markup; webkit SSL) before treating it as a regression.
- [ ] Preview the dashboard against a fresh report.
- [ ] Verify an Android device via Mobile MCP / `adb devices` when available.
- [ ] Create `tests/e2e-cross-platform/web-android-sync.spec.ts`.
- [ ] Fill `bdl_email` / `bdl_password` in `projects/bdl-fleet-management/project-info.csv` if still blank.

## Blockers
- Claude (filesystem MCP) cannot run git, PowerShell, Appium, or tests; those must be run by the user.
