---
name: visual-regression
description: Use when a UI change needs screenshot-diff coverage beyond functional assertions. Do not use for dynamic/canvas-heavy surfaces without masking strategy.
metadata:
  opencode/autoinvoke: true
---

# visual-regression
- Baseline screenshots are versioned artifacts; update baselines only with explicit approval after viewing the diff.
- Mask/avoid dynamic regions (timestamps, ads, random data) or the suite will flake by design.
- Capture at the project's standard viewports/themes; store under the project's test-results path, never commit ad-hoc dumps.
- A visual diff is evidence for triage (`selector`/UI tag), not proof of a functional pass — pair with role-based assertions.
