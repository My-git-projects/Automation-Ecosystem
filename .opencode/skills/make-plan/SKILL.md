---
name: make-plan
description: Use when starting multi-step or multi-file work that needs an ordered plan before implementation. Do not use for single-step trivial changes.
metadata:
  opencode/autoinvoke: true
---

# make-plan
1. State goal, assumptions, and verifiable done-criteria (Karpathy) before steps.
2. Ordered steps, each independently verifiable; mark which agent/skill applies per step.
3. Call out risks, forbidden paths (prod code for healers, global config, C: writes), and confirmation gates.
4. Output ends with the exact first command/action and the verification step for the whole plan.
Keep plans in-conversation by default; write a plan file only when the user explicitly asks.
