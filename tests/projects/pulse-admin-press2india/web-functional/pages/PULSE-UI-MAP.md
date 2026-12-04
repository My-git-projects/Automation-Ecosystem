# Pulse Admin UI Order Flow Map

Recon date: 2026-12-02
Environment: staging only
Status: Step 1 live recon completed for one normal paid order using `baseline-customers.csv` row 1. The user explicitly skipped Order B. The on-account/no-payment path is unverified.

No customer name, phone number, password, or token is recorded in this map. The existing `LoginPage` and shared test helpers should be reused when implementing the spec.

## Screen and action map

| Screen | Observed URL / route pattern | Resilient UI controls observed | Action and network evidence |
|---|---|---|---|
| Login | `/auth/jwt/login` | Email textbox, Password textbox, `LAUNCH` button | Login reached `/dashboard`. Capture the actual login response during spec implementation; the retained recon request list did not include a login request. |
| Dashboard / navigation | `/dashboard` | Orders navigation/menu; Create Order link | Create Order opens `/dashboard/orders/new`. |
| Create order | `/dashboard/orders/new` | Store combobox; customer search textbox (`Search customer (F2) — mobile, name, ID or order`); `Clean` service; `Shirt & T-shirt` family; `Shirt` item; `Quantity for Shirt`; submit action | Selecting the row 1 customer for Chandivali raised `Customer store is different` (customer assigned to Panvel); user explicitly approved proceeding. `POST /orders` returned 200. Existing Shift #5 was already open, so no shift was created and no opening balances or remark were entered. |
| Manage orders | `/dashboard/orders/status` | Stage headers `Received`, `Inspect`, `Process`, `Ready`, `Delivered`; target order row; row action with tooltip `View/Record Payment Invoice` | Use row-scoped locators because the payment action is repeated and has no stable accessible name. The row action opens invoice/payment workflow. |
| Order details | `/dashboard/orders/status/{orderId}` | `Delivery / Handover`; stage/action controls; invoice view | Before invoice generation, the invoice read returned 404 (no invoice existed yet). Use Manage Order's row payment action to generate it. |
| Inspection | `/dashboard/orders/inspection?scan={garmentId}` | Selected order context; `Mark All Inspected (5)`; `Send to Processing` | `POST /garments/{id}/status` returned 200 for garment updates. Sending to processing displayed confirmation that five items moved. |
| Processing scan | Order detail page with modal `Scan item — ready for dispatch` | `Item tag / barcode` textbox; `Load` button | Read each `IT...` garment tag from the order UI at runtime. `POST /garments/{id}/process/fast-track-ready` returned 200; the order advanced to Ready. Do not hardcode tag numbers. |
| Invoice and payment | Manage Order row action opens invoice/payment dialog | `Generate Invoice`; payment mode control; `Amount Received`; `Record Payment` | Generate invoice, select Cash, fill the full pending amount, record payment. Invoice generation and `POST /orders/{orderId}/payments` returned 200. UI showed payment `Success` and type `Cash`. |
| Handover | Order detail `Delivery / Handover` dialog, followed by handover dialog | `Customer collects from store`; `Continue to handover`; `The customer (self)`; confirm action | `POST /orders/{orderId}/handover` returned 200; order reached Delivered and UI showed collected by the customer. |
| Logout | From dashboard navigation | `Logout`; confirmation dialog; dialog `Logout` button | After confirmation, route returned to `/auth/jwt/login` and the Email textbox was visible. |

## Verified Order A data and outcome

- Customer selection: first baseline customer, identified only as `baseline-customers.csv row 1`.
- Store and service: Chandivali; Clean.
- Items: Shirt × 5.
- Order number: `ST152-1226-000002`.
- Invoice number: `ST152-1226000001`.
- Total recorded in the UI: ₹1,020.
- Garment tags observed in the UI: `IT00000211`, `IT00000212`, `IT00000213`, `IT00000214`, `IT00000215`.
- Result: all five garments inspected and processed; cash payment recorded in full; customer-self handover completed; order status Delivered; logout returned to the login route.
- Order B: skipped per the user's instruction. No on-account behavior was tested. Row 1 required full payment, so it must not be described as an on-account customer.

## Implementation notes for the next step

- Reuse the Pulse-local `tests/projects/pulse-admin-press2india/helpers/` modules and `tests/projects/pulse-admin-press2india/web-functional/pages/` page objects. Run Pulse cases with `--project=pulse-admin`.
- Add page objects for order creation, inspection/processing, and invoice/handover as needed, matching `LoginPage.ts` style.
- In the UI spec, capture the order ID from the UI's `POST /orders` response and register it in `createdOrders` for cleanup. Derive all garment IDs/tags from the page; verify API state after each phase.
- Keep the spec to the approved paid Order A flow. Do not add Order B or claim on-account coverage without a separate user-approved customer and live recon.
- Add the spec to `dashboard/phase3/ecosystem.config.json` staging-workflows only after the page objects and spec are ready.
- The Playwright MCP live run is a manual UI recon, not an execution of a repository Playwright spec. Run the spec separately and list tests with `--list --reporter=list` to avoid replacing the latest run report.
