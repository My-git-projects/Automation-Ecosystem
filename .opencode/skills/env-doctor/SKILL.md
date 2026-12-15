---
name: env-doctor
description: Use when runs fail at startup or the environment is suspect: ports, Ollama, Appium/device, browsers, forbidden ports. Do not use to diagnose application-logic failures triage already classified.
metadata:
  opencode/autoinvoke: true
---

# env-doctor
Preflight checks, in order:
1. Ports: assistant must never bind 8765/8766 (guard exists); Appium on 4723 when Android in scope.
2. Services: Ollama reachable + required models present (assistant), browsers installed (`npx playwright install` state).
3. Device: `mobile_list_available_devices`; stop if Appium already owns the target device.
4. Files: gitignored credential files present/absent as the project expects (absent => specs must skip, not crash).
5. Repo hygiene: `git status` — note concurrent-session branch switches before blaming code.
Output: each check pass/fail with evidence; fix only environment (never test logic) under this skill.
