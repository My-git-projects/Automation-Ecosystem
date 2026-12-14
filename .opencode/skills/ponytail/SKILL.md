---
name: ponytail
description: Use for minimal-diff implementation in app code (home-server Go, assistant Python): stdlib/reuse first, no new dependency or abstraction without real need. Do not use to justify skipping tests or verification.
metadata:
  opencode/autoinvoke: true
---

# ponytail (minimal-diff mode)
- Ladder: does it need to exist? -> stdlib/existing helper -> existing dependency -> smallest new code. Stop at the first rung that works.
- No new abstraction without 3+ real uses; no config knob for a value that never changes.
- Deleting code is a feature: prefer removal over addition when behavior is preserved.
- Still non-negotiable: failing-first test evidence, redaction/security checks, and verification-before-completion. Minimal diff, not minimal rigor.
Pairs with karpathy-guidelines; this skill is the aggressive form for app code.
