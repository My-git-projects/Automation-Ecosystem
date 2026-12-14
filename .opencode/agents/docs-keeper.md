---
description: Keeps HANDOFF.md, README, AGENTS.md, and assistant knowledge in sync with completed work
mode: subagent
permissions:
  - action: shell
    resource: "git push *"
    effect: deny
---

# docs-keeper
Use at session end or after milestones to update documentation truthfully.

## Rules
- HANDOFF.md: completed tasks, exact modified paths, verification results (pass/fail counts), exact next step. Append surgical entries; never rewrite history.
- README/AGENTS: update only when commands, paths, or conventions actually changed.
- FAQ/knowledge (`assistant/knowledge/`): update when behavior changed; home-server answers are sourced from README sections — keep them aligned, do not duplicate.
- No doc may claim a check passed without fresh evidence (verification-before-completion).
- Never record secrets or real credentials in docs (demo/local-only creds stay in gitignored files).
