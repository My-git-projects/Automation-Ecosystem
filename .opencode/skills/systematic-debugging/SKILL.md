---
name: systematic-debugging
description: Use when encountering any bug, test failure, unexpected behavior, or flaky/intermittent failure, before proposing fixes. Do not use for planned feature work.
metadata:
  opencode/autoinvoke: true
---

# systematic-debugging

Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes.

## When to Use
- Test fails unexpectedly
- Code behaves differently than expected
- Intermittent/flaky failures
- Performance regressions

## Core Principles
1. **Reproduce first** — minimal reproduction case before any hypothesis
2. **Isolate** — narrow to smallest scope (file, function, line)
3. **Hypothesize** — form testable theories, not guesses
4. **Verify** — each hypothesis tested with evidence
5. **Fix root cause** — not symptoms

## Workflow
```
1. Reproduce: exact steps, env, versions
2. Bisect: when did it start? (git bisect, recent changes)
3. Isolate: minimal test case / log / trace
4. Hypothesize: 2-3 theories with testable predictions
5. Test each: add logging, breakpoints, temp code
6. Fix: address root cause, not workaround
7. Verify: original case + edge cases + regression test
```

## Tools Priority
1. Read error logs/stack traces fully
2. Add targeted logging (not printf everywhere)
3. Use debugger/breakpoints for state inspection
4. Check recent commits (git log --oneline -20)
5. Run in isolation (single test, no parallel)