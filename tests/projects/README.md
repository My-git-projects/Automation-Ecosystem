# Application test suites

Each application's tests, helpers, modules, and scenarios live under its own folder. Playwright exposes a dedicated project selector for each application.

- `pulse-admin-press2india/` — Pulse Admin web-functional specs, reusable helpers, regression modules, and S01–S07 scenarios. Run with `npm run test:pulse` or `npx playwright test --project=pulse-admin`.
- `bdl-fleet-management/` — BDL Fleet Management web-functional specs. Run with `npm run test:bdl` or `npx playwright test --project=bdl-fleet-management`.
- `tests/web-functional/` at the test root is reserved for generic automation-framework smoke checks.

Project runner scripts are kept beside each application's project data under `projects/<project-id>/scripts/`. `npm run test:all` is the explicit cross-project command.
