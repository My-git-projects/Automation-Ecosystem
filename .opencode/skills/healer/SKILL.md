---
name: healer
description: Use only when triage classified a failure as script and the user explicitly permitted a healing patch to test code. Never auto-apply without confirmation.
metadata:
  opencode/autoinvoke: true
---

# healer

Skill wrapper around `qa-self-heal-patcher` for the AI-triage script-issue branch.
Use when triage classifies a failure as a script issue and the user has
explicitly permitted a healing patch. Never auto-apply: always ask first.

## Process (Superpowers + Karpathy)
1. Confirm permission recorded (`permitted: true` from the triage prompt). No permission → advisory only.
2. Investigate with `systematic-debugging`: reproduce, isolate, hypothesize (max 3), verify with evidence.
3. Draft the fix diff with `qwen-coder:latest` (Ollama). qwen-coder is used only for fix diffs.
4. Apply surgically (Karpathy): only test code in `tests/`, smallest change, no reformatting.
5. Run `verification-before-completion`: re-run the affected spec; report fresh output.

## Guardrails (from qa-self-heal-patcher)
- ❌ Never modify application/production code
- ❌ Never run in CI/prod pipelines
- ✅ Only test code in `tests/` — update locators to resilient patterns (`getByRole`, `getByTestId`, accessibility ID), fix waits/races
- ✅ Max 3 auto-fix attempts per test
- ✅ `verification-before-completion` required after any patch
