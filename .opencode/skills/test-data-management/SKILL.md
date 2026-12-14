---
name: test-data-management
description: Use when a suite needs seed/factory/teardown data or shared-state handoffs between web and Android. Do not use to create data in production/shared environments without confirmation.
metadata:
  opencode/autoinvoke: true
---

# test-data-management
- Lifecycle: create -> use -> teardown, in `afterAll`/finally even on failure; leftover data is a defect.
- Prefer API seeding over UI clicking for setup; UI steps belong to the scenario under test.
- Dynamic IDs flow through variables and `shared-state/session.json` — never hardcode, never copy from another run.
- Demo/local credential files stay gitignored; specs must skip gracefully when absent (getSafe pattern).
- Shared accounts + parallel workers: assume collisions unless isolation is proven (flake-hunter territory).
