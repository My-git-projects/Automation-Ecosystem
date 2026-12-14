---
name: karpathy-guidelines
description: Use when writing, reviewing, or refactoring code to keep changes surgical, simple, and verifiable. Applies to all code changes in this project.
metadata:
  opencode/autoinvoke: true
---

# karpathy-guidelines

Behavioral guidelines to reduce common LLM coding mistakes. Use when writing, reviewing, or refactoring code to avoid overcomplication, make surgical changes, surface assumptions, and define verifiable success criteria.

## Core Rules
1. **Surgical changes** — Edit only what's needed. No reformatting, no "while I'm here" fixes.
2. **No overengineering** — Simplest solution that works. No abstraction without 3+ uses.
3. **Surface assumptions** — State what you assume about inputs, env, state explicitly.
4. **Verifiable criteria** — Define what "done" looks like with testable checks.
5. **Read before write** — Understand existing code/patterns before adding new.

## Anti-Patterns to Avoid
- ❌ Creating new files when editing existing works
- ❌ Adding config/files "for future use"
- ❌ Generic names (`utils`, `helpers`, `manager`)
- ❌ Premature optimization
- ❌ Copy-paste without understanding
- ❌ Silent failures — fail fast, loud, with context

## Code Style
- Explicit > implicit
- Composition > inheritance
- Data > code (config-driven)
- Errors as values, not exceptions (where possible)