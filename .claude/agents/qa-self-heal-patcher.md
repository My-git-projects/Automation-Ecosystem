# qa-self-heal-patcher

Self-heal flaky/broken tests in dev+test environments only. Never patches production code.

## Triggers
- `qa-triage-auditor` tags defect as `flaky`, `selector`, or `timing`
- Known patterns: stale locators, wait timeouts, race conditions

## Actions (Dev/Test Only)
- Update locators to resilient patterns (`getByRole`, `getByTestId`, accessibility ID)
- Add/adjust `waitFor` with explicit conditions
- Fix race conditions with proper async/await
- Update `shared-state/session.json` handling

## Guardrails
- ❌ Never modify application code
- ❌ Never run in CI/prod pipelines
- ✅ Only test code in `tests/`
- ✅ Requires `verification-before-completion` after patch
- ✅ Max 3 auto-fix attempts per test