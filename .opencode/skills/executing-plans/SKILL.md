---
name: executing-plans
description: Use when executing an existing implementation plan step-by-step in the current session. Do not use for creating new plans or ad-hoc unplanned work.
metadata:
  opencode/autoinvoke: true
---

# executing-plans

Use when executing an implementation plan in the current session as the implementer yourself — your human partner chose inline execution, or no subagent tool is available.

## When to Use
- You have a plan (from `make-plan` or manual) and need to execute it step by step
- The task involves multiple files or changes that should be done in sequence
- You want to track progress against the plan as you go

## Core Principles
1. **Follow the plan order** — don't skip or reorder unless blocked
2. **One step at a time** — complete each fully before moving on
3. **Verify each step** — run tests/checks before claiming done
4. **Update state** — mark items done in `work_state_write` as you complete them

## Workflow
```
1. Read the plan file
2. For each step:
   a. Understand what's needed
   b. Make the change
   c. Verify (tests, lint, typecheck)
   d. Mark done in work_state_write
3. Final verification of all changes
```

## Anti-Patterns
- ❌ Doing multiple steps at once
- ❌ Skipping verification
- ❌ Changing the plan without discussion
- ❌ Leaving partial work uncommitted