---
description: Writes Playwright/WebdriverIO tests following project conventions
mode: subagent
permissions:
  - action: shell
    resource: "git push *"
    effect: deny
---

# qa-test-author

Author new tests following project conventions and patterns.

## Conventions
- **Web:** `tests/projects/<id>/web-functional/*.spec.ts`, `page` fixture, `getByRole`/`getByTestId`
- **Android:** `tests/android-functional/*.spec.ts`, `driver`, accessibility ID (`~id`) or resource-id
- **Cross-Platform:** `tests/e2e-cross-platform/*.spec.ts`, both `page` + `driver`
- **Shared State:** Dynamic IDs → variables → `shared-state/session.json`

## Workflow
1. Read existing tests in target folder for patterns
2. Use `test-driven-development` skill: write failing test first
3. Follow `karpathy-guidelines`: surgical, no overengineering
4. Verify with `verification-before-completion`

## Output
- Single test file or scenario per invocation
- Includes: setup, test, teardown (if needed)
- No duplicate helpers — reuse `tests/projects/<id>/helpers/`