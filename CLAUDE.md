# Automation Ecosystem Rules
- **Root:** `D:\Automation-Ecosystem` (TypeScript + Playwright Test Runner)
- **Web Functional:** `tests/web-functional/*.spec.ts`
- **Android Functional:** `tests/android-functional/*.spec.ts` (uses `webdriverio` + Appium on port `4723`)
- **Cross-Platform E2E:** `tests/e2e-cross-platform/*.spec.ts` (combines Playwright `page` + WebdriverIO Android `driver` in one test)
- **Non-Functional:** `tests/non-functional/performance/` (k6 & JMeter), `lighthouse-a11y/` (Axe/Lighthouse), `android-vitals/` (ADB dumpsys)
- **Shared State:** Store runtime tokens/IDs passed between Web and Android in `shared-state/session.json`.

---

## Guardrails (Karpathy Rules)
1. **Surgical changes only** — edit minimal scope, no reformatting
2. **No overengineering** — simplest solution, no abstraction without 3+ uses
3. **Surface assumptions** — state input/env/state assumptions explicitly
4. **Verifiable criteria** — define "done" with testable checks
5. **Read before write** — understand existing patterns first
6. **Fail fast, loud** — no silent failures; errors with context

## Skill Gating
- Skills load by tag: `executing-plans`, `systematic-debugging`, `test-driven-development`, `verification-before-completion`, `karpathy-guidelines`, `ui-ux-pro-max`
- Invoke via `/<skill-name>` only when task matches skill purpose

## Local Memory (claude-mem)
- **LLM:** Ollama `qwen2.5-coder:3b` (16K–32K context, single-session inline)
- **Cloud Sync:** OFF (cmem.ai Pro disabled)
- **Proxy:** Headroom at `127.0.0.1:8787` → Ollama `11434`
- **Storage:** Local SQLite only, no cloud persistence

## Mobile MCP
- **Idle during Appium runs** — release device when Appium (`:4723`) active
- Use `mobile_list_available_devices` first; allocate only when needed
- Prefer `mobile_launch_app` / `mobile_open_url` over UI navigation