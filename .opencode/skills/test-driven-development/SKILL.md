---
name: test-driven-development
description: Use when implementing any feature or bugfix, before writing implementation code: failing test first. Do not use for documentation-only changes.
metadata:
  opencode/autoinvoke: true
---

# test-driven-development

Use when implementing any feature or bugfix, before writing implementation code.

## When to Use
- New feature development
- Bug fixes (write failing test first)
- Refactoring with behavior preservation
- API contract changes

## Core Principles
1. **Red** — Write a failing test that defines expected behavior
2. **Green** — Write minimal code to pass the test
3. **Refactor** — Clean up while keeping tests green

## Workflow
```
1. Understand requirement / bug
2. Write test(s) that fail (Red)
   - Test name describes behavior
   - Test isolates single behavior
   - Test is deterministic
3. Run test → confirm failure
4. Write implementation (Green)
   - Minimal code to pass
   - No extra features
5. Run test → confirm pass
6. Refactor (optional)
   - Remove duplication
   - Improve readability
   - Run tests after each change
```

## Test Conventions (This Project)
- **Web:** Playwright `test()`, `page` fixture, resilient locators (`getByRole`, `getByTestId`)
- **Android:** WebdriverIO + Appium, accessibility IDs preferred
- **Cross-Platform:** Combined `page` + `driver` in one test
- **Shared State:** Use `shared-state/session.json` for dynamic IDs
- **Isolation:** Each test independent, no shared mutable state