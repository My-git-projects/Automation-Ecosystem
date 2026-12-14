---
name: api-contract-testing
description: Use when testing API-driven surfaces (Pulse, BDL, home-server): request/response contract, schema drift, status/error shape. Do not use for pure-UI flows with no API leg.
metadata:
  opencode/autoinvoke: true
---

# api-contract-testing
- Assert contract, not just status 200: schema/fields, error shape, content type, auth behavior (401/403 paths).
- Authenticate like the app (cookie/Bearer as designed); never embed real credentials — env/gitignored files only.
- Negative cases: missing/invalid token, malformed payload, boundary values.
- Drift handling: a contract break is `api`-tagged for qa-triage-auditor; do not loosen assertions to make it pass without a decision note.
- Keep request/response samples redacted in reports (no tokens/PII).
