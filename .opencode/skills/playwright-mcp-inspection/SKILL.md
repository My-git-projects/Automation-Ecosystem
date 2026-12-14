---
name: playwright-mcp-inspection
description: Use when you need live DOM inspection of a running web app via Playwright MCP before writing/fixing locators. Do not use in CI or headless batch runs.
metadata:
  opencode/autoinvoke: true
---

# playwright-mcp-inspection
Live inspection workflow (complements, never replaces, written specs):

1. Launch the target app with its project launcher; note URL/port (respect forbidden ports, e.g. assistant 8765/8766).
2. Inspect DOM/accessibility tree via Playwright MCP; verify role/label/testid candidates actually exist and are unique.
3. Prefer user-facing locators found in the live tree; record stable attributes only.
4. Close inspection sessions when done; evidence taken live must be re-verified by a written spec run afterwards.
Guardrail: inspection is read-only exploration of dev/test environments only — no mutating clicks on shared/production data without confirmation.
