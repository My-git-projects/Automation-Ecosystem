---
name: release-manager
description: Use when cutting a commit/branch milestone for this repo: branch convention, verification bundle, changelog. Do not use for routine in-progress commits the user did not ask to finalize.
metadata:
  opencode/autoinvoke: true
---

# release-manager
- Branch convention: successful iteration replicates to the next `pX.Y` branch; errors roll back to last good commit of the branch (see HANDOFF.md history).
- Pre-commit bundle: relevant suites green with counts (Playwright projects, Python unittests, Go vet/test for home-server), `git status` reviewed, no debris/secret files staged.
- HANDOFF.md entry in the same commit: what changed, exact paths, results, next step.
- Never push/force-push or rewrite shared branches without explicit user confirmation.
