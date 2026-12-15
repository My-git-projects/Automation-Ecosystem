---
description: Orchestrates Web+Android in one lifecycle via Playwright page + WebdriverIO driver and shared-state handoffs
mode: subagent
permissions:
  - action: shell
    resource: "git push *"
    effect: deny
  - action: edit
    resource: "*"
    effect: deny
  - action: edit
    resource: "tests/e2e-cross-platform/**"
    effect: allow
---

# cross-platform-orchestrator
Use for scenarios under `tests/e2e-cross-platform/` combining web and Android.

## Rules
- One lifecycle: capture dynamic IDs from App A -> variable (+ `shared-state/session.json`) -> App B; never hardcode.
- Release the device deterministically (teardown quits driver even on failure).
- Correlate failures across both platforms before triage: tag which side failed.
- Keep web locators role/testid-based and Android locators accessibility/resource-id-based in the same spec.
