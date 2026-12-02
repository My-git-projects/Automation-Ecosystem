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

- `tests/web-functional/pages/PULSE-UI-MAP.md` — observed routes, controls, and network actions.
- `tests/web-functional/pages/LoginPage.ts` — existing login page object to reuse.
- `tests/helpers/pulse-config.ts` — staging URL, environment-backed/project-file credentials, customer CSV, and test settings.
- `tests/helpers/pulse-fixtures.ts` — authenticated session, API, selected store/customer, and created-order cleanup fixture.
- `tests/helpers/pulse-api.ts` — order, garment, invoice, payment, and handover API methods.
- `tests/helpers/pulse-reporting.ts` — secret redaction and dashboard case metadata.

The UI spec `tests/web-functional/pulse-ui-order-flow.spec.ts` is now present in the checkout with page objects and the paid Order A flow. It has not been executed as a repository Playwright test in this checkpoint, so its automated result remains unknown.

## Run script

From PowerShell at the repository root:

```powershell
.\Run-Pulse-UI-Order-Flow.ps1
```

The script lists the spec with `--list --reporter=list` first, then runs it visibly (`--headed`) in Chromium with one worker. It currently finds the spec and will execute it when invoked. The test captures the UI order response, registers the order in `createdOrders`, reads garment tags from the order UI, and verifies state through the API helpers. Check the dashboard staging workflow configuration before relying on dashboard-triggered execution.

Manual equivalent commands:

```powershell
npx playwright test tests/web-functional/pulse-ui-order-flow.spec.ts --list --reporter=list
npx playwright test tests/web-functional/pulse-ui-order-flow.spec.ts --project=chromium --workers=1 --headed
```

## Next verification steps

1. Review the existing page objects/spec against the live map and confirm the project staging workflow points to it.
2. Run the test using `Run-Pulse-UI-Order-Flow.ps1`; record failures and manual interventions. Do not add the skipped on-account branch without a separately approved customer and recon.
