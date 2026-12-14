# Project-local OpenCode agents & skills

Scope: **this project only** (`D:\Automation-Ecosystem-clean`). Nothing here is
installed to the global OpenCode config (`~/.config/opencode/`) or anywhere on
the C: drive. Files are plain Markdown (~KB each), no installs, no model downloads.

## Contents

- `agents/` — 13 subagents with V2 frontmatter (`description`, `mode: subagent`,
  `permissions`). Original 4 mirrored from `.claude/agents/`; added 2026-12-12:
  `android-automation-engineer`, `cross-platform-orchestrator`,
  `performance-engineer`, `accessibility-auditor`, `code-reviewer`,
  `security-reviewer`, `flake-hunter`, `docs-keeper`, `observability-analyst`.
  Read-only agents deny `edit` and `shell`; scoped agents may edit only their
  sanctioned tree (e.g. `qa-self-heal-patcher` → `tests/**`,
  `performance-engineer` → `tests/non-functional/**`).
- `skills/` — 17 skills as `skills/<id>/SKILL.md` with narrow trigger
  descriptions (loaded only when the task matches; never auto-run at session
  start, no hooks). Original 7 mirrored from `.claude/skills/`; added
  2026-12-12: `api-contract-testing`, `env-doctor`, `make-plan`,
  `playwright-mcp-inspection`, `ponytail`, `release-manager`,
  `test-data-management`, `visual-regression`; also present:
  `web-animations`; added 2026-12-14: `live-demo-confirm`.

Canonical source remains `.claude/`; re-run the mirror when `.claude/` changes:
copy body, refresh frontmatter description/permissions.

## Invoking

- Skills: matched by description, or explicitly via `@<skill-id>` / the skill tool.
- Agents: ask the primary agent to delegate, e.g. "Use the qa-triage-auditor
  subagent to categorize this run". Subagents run only when invoked.

## Future option: grab from this project into other projects / global

1. **Per-project grab (preferred, no C: global pollution):** in another project's
   `opencode.jsonc`, add this folder to `skills` (absolute or `~/` path), e.g.
   `"skills": ["D:/Automation-Ecosystem-clean/.opencode/skills"]`, and copy the
   wanted `agents/*.md` into that project's `.opencode/agents/`.
2. **Global grab (all projects):** copy `agents/*.md` →
   `~/.config/opencode/agents/` and `skills/*/` → `~/.config/opencode/skills/`.
   Use `.opencode/promote-to-global.ps1 -WhatIf` first to preview; it asks for
   confirmation before writing anywhere.
