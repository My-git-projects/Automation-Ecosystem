# Pulse Admin UI Run Record

**Branch:** `dev-p3.1`
**Environment:** Press2India staging
**Run type:** Live UI reconnaissance using Playwright MCP, not a repository Playwright spec execution
**Date:** 2026-12-02

## Outcome

One paid customer order was completed end-to-end through the UI. Order B was skipped as requested. The on-account/no-payment path remains unverified.

## Recorded test data

| Field | Recorded value |
|---|---|
| Customer selection | `baseline-customers.csv` row 1 (personal contact details intentionally omitted) |
| Store | Chandivali |
| Service | Clean |
| Item / quantity | Shirt × 5 |
| Order number | `ST152-1226-000002` |
| UI total | ₹1,020 |
| Invoice number | `ST152-1226000001` |
| Garment tags | `IT00000211`, `IT00000212`, `IT00000213`, `IT00000214`, `IT00000215` |
| Payment | Full amount, cash; invoice displayed `Success` |
| Handover | Customer collected from store; order reached `Delivered` |
| Logout | Returned to `/auth/jwt/login` |

The order, garment processing, payment, and handover requests observed during recon returned HTTP 200.

## Manual intervention and decisions

1. **Cross-store warning:** The selected row 1 customer was assigned to Panvel while the order was for Chandivali. The UI displayed `Customer store is different`. Proceeding was done only after the user explicitly authorized it.
2. **Shift state:** Chandivali already had Shift #5 open. No shift was opened, and no cash-in-till, banking, petty-cash, or remark values were entered during this order run.
3. **Payment form:** Cash was selected and the full pending amount of ₹1,020 was entered before recording payment.
4. **Order B:** Skipped per the user's instruction. Row 1 required full payment and was not established as an on-account customer.
5. **Logout:** The UI required confirmation before returning to the login page.

No customer phone, customer name, password, or auth token is included in this report.

## Files relevant to continuing the automation

- `tests/projects/pulse-admin-press2india/web-functional/pages/PULSE-UI-MAP.md` — observed routes, controls, and network actions.
- `tests/projects/pulse-admin-press2india/web-functional/pages/LoginPage.ts` — Pulse login page object.
- `tests/projects/pulse-admin-press2india/helpers/pulse-config.ts` — staging URL, environment-backed/project-file credentials, customer CSV, and test settings.
- `tests/projects/pulse-admin-press2india/helpers/pulse-fixtures.ts` — authenticated session, API, selected store/customer, and created-order cleanup fixture.
- `tests/projects/pulse-admin-press2india/helpers/pulse-api.ts` — order, garment, invoice, payment, and handover API methods.
- `tests/projects/pulse-admin-press2india/helpers/pulse-reporting.ts` — secret redaction and dashboard case metadata.

The UI spec `tests/projects/pulse-admin-press2india/web-functional/pulse-ui-order-flow.spec.ts` contains the paid Order A flow. It has since passed a headed Chromium run.

## Run script

From PowerShell at the repository root, use the Pulse-scoped runner:

```powershell
.\projects\pulse-admin-press2india\scripts\run-tests.ps1 -Spec 'web-functional\pulse-ui-order-flow.spec.ts'
```

The project runner defaults to visible Chromium with one worker. Use `-ListOnly` to list tests without running them, or `-Headless` for a headless run. `run-ui-order-flow.ps1` is the focused Pulse launcher for this spec.

Manual equivalent commands:

```powershell
npx playwright test tests/projects/pulse-admin-press2india/web-functional/pulse-ui-order-flow.spec.ts --project=pulse-admin --workers=1 --headed
```

## Next verification steps

1. Run Pulse checks with `npm run test:pulse` or BDL checks with `npm run test:bdl`; each command is restricted to its own Playwright project.
2. Use `npm run test:all` only when intentionally running the entire automation ecosystem. Do not add the skipped on-account branch without a separately approved customer and recon.
