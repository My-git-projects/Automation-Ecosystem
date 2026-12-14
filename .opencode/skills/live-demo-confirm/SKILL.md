---
name: live-demo-confirm
description: Use when the user wants a live headed-browser demo where every click/action is narrated and confirmed in realtime before a script is finalized. Do not use for unattended regression/CI runs.
metadata:
  opencode/autoinvoke: true
---

# live-demo-confirm

Interactive, user-confirmed demo of a URL/section → approved steps → generated spec.
Complements `playwright-mcp-inspection` (locator discovery) and `qa-test-author`
(spec writing); never replaces the written spec run afterwards.

## Required inputs (ask for any missing before starting)
- URL + section/module name; heading flow from MoM if provided (MoM is a
  requirements source, never ground truth over the live UI — flag mismatches).
- Credential **env var names only**; never print, screenshot, log, or commit values
  (also redact anything credential-shaped in a MoM).
- Case set: positive → negative → boundary. Boundary values only from limits
  stated in the MoM/UI; unstated limits go to an "Assumptions / open questions"
  list — never invented.

## Protocol
1. **Pre-flight** (`env-doctor` rules): headed browser launches, URL reachable,
   credential env vars present. Any failure → stop, report, no demo.
2. **Plan gate:** show the numbered step list (action + intended locator) BEFORE
   the first click. Wait for approval/edit. Ambiguities listed as assumptions.
3. **Per-step confirm loop** — for every step:
   - Narrate intent + locator ("Clicking Save — role=button 'Save'") → wait for
     `ok` / `edit: …` / `skip` / `stop`.
   - Execute one action, then show resulting state (URL, assertion, screenshot
     path). A failed checkpoint pauses automatically with evidence — never
     auto-continue past it.
   - `edit:` overrides the planned action/locator and is recorded verbatim.
   - `skip` is recorded (step + reason if given); it is not silently dropped.
4. **Destructive double-confirm:** delete, lockout, or real-submit steps need an
   explicit typed confirmation beyond `ok` before executing.
5. **Manual takeover:** CAPTCHA/MFA/SSO → pause with "complete this in the
   browser window, then reply `resumed`". Never attempt to bypass them.
6. **No-write rule:** create no spec file until the user says `generate script`.
   `stop` at any point → halt, preserve evidence/run log, write nothing.
7. **Post-demo close-out:** approved steps → `qa-test-author` writes the spec →
   full run under `verification-before-completion` → report filled to the user's
   template, failures with screenshot/trace + `qa-triage-auditor` tag
   (when MoM-sourced, add the traceability matrix as an annexure).
8. **Telegram:** on completion send exactly one summary via the user's
   notify-done workflow (`✅ Done [<project>]:` + counts/paths/<500 chars,
   no secrets). If the send fails, note it in chat; do not retry blindly.

## Run log (one entry per step)
`step# | narration | user decision (ok/edit/skip) | locator used | result | evidence path`

## Guardrails
- ❌ Never write/commit a spec before `generate script`; never hardcode credentials
- ❌ Never auto-continue past a failed checkpoint or a `stop`
- ❌ Never invent field limits, flows, or MoM rules not actually stated
- ✅ Headed browser only — this skill is invalid headless/CI, where the plain
  spec-run workflow applies instead
- ✅ Live evidence must be re-verified by the written spec run afterwards
