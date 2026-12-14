---
name: verification-before-completion
description: Use before claiming work is complete, fixed, or passing, and before committing: requires fresh verification evidence. Do not use as a substitute for running the checks.
metadata:
  opencode/autoinvoke: true
---

# verification-before-completion

Use when about to claim work is complete, fixed, or passing, before committing or creating PRs — requires running verification commands and confirming output before making any success claims; evidence before assertions always.

## When to Use
- Before saying "done", "fixed", "working", "passes"
- Before commit or PR creation
- After any implementation or fix

## Required Verification Steps
```
1. Run the test suite: npx playwright test (or relevant command)
2. Check lint/typecheck: npm run lint && npx tsc --noEmit
3. Verify specific test(s) related to changes pass
4. Check no regressions in related areas
5. Confirm output matches expected behavior
```

## Evidence Required
- ✅ Test output showing passes
- ✅ Lint/typecheck clean
- ✅ Specific test names that validate the change
- ❌ No "I think it works" — show the output

## Anti-Patterns
- ❌ Claiming success without running tests
- ❌ Running only subset of tests
- ❌ Ignoring lint/type errors
- ❌ Assuming "it worked before" means it works now