/**
 * Thin, typed client for the Pulse Admin API calls used by the JMeter plans
 * (Pulse_Order_Lifecycle_*.jmx, Pulse_Employee_Ticket_Flow.jmx, Pulse_Shift_Close_Open.jmx).
 * Every call keeps the raw APIResponse so specs can assert status codes and messages.
 * Failures are attached to the test report with secrets redacted.
 */
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test';
import { PULSE, RUN_ID, UI_ORIGIN } from './pulse-config';
import { describeResponse } from './pulse-reporting';

export interface Garment { id: string; garmentTagNumber: string; status: string; orderId?: string }

/** Garment statuses before inspection (press2india staging starts tickets at received / received_at_store). */
export const isPreInspection = (status: string): boolean => /^received/.test(status) || status === 'pending';
export interface CreatedOrder { id: string; orderNumber: string; garments: Garment[] }
/** Order payment modes accepted by the Record Payment dialog (wallet uses walletAmount). */
export type PaymentMode = 'cash' | 'upi' | 'card' | 'wallet' | 'bank_transfer' | 'cheque';
/** Wallet top-up modes ("bank" is sent as net_banking by the app). */
export type TopupMode = 'cash' | 'upi' | 'card' | 'net_banking';

export function decodeJwt(token: string): Record<string, any> {
  const part = token.split('.')[1] ?? '';
  return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
}

export function deliveryDateIso(days = PULSE.deliveryDays): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export class PulseApi {
  constructor(
    private readonly request: APIRequestContext,
    readonly baseUrl: string,
    private readonly token?: string,
  ) {}

  /** Same API, different (or no) token: used for negative auth cases. */
  withToken(token?: string): PulseApi {
    return new PulseApi(this.request, this.baseUrl, token);
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: UI_ORIGIN,
      Referer: `${UI_ORIGIN}/`,
      ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      ...extra,
    };
  }

  async call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, data?: unknown, extra?: Record<string, string>): Promise<APIResponse> {
    return this.request.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers(extra),
      data: data === undefined ? undefined : JSON.stringify(data),
      failOnStatusCode: false,
      timeout: 60_000,
    });
  }

  /** Asserts an expected status set; on mismatch attaches a redacted request/response summary. */
  async expectStatus(res: APIResponse, ok: number[] | number, label: string): Promise<void> {
    const allowed = Array.isArray(ok) ? ok : [ok];
    if (!allowed.includes(res.status())) {
      const summary = await describeResponse(res, label);
      await test.info().attach(`failed-${label}`, { body: summary, contentType: 'application/json' });
      expect(res.status(), `${label}: unexpected status\n${summary}`).toBe(allowed[0]);
    }
  }

  async json<T = any>(res: APIResponse, label: string, ok: number[] | number = 200): Promise<T> {
    await this.expectStatus(res, ok, label);
    return (await res.json()) as T;
  }

  // ------------------------------------------------------------ auth ----
  login(email: string, password: string) {
    return this.call('POST', '/auth/login', { email, password });
  }

  // ------------------------------------------------------ store/shift ----
  stores() {
    return this.call('GET', `/stores?filter=${encodeURIComponent(JSON.stringify({ where: { isDeleted: false } }))}`);
  }
  activeShift(storeId: string) {
    return this.call('GET', `/shifts/active?storeId=${storeId}`);
  }
  shiftCollected(shiftId: string) {
    return this.call('GET', `/shifts/${shiftId}/collected`);
  }
  closeShift(shiftId: string, body: unknown) {
    return this.call('POST', `/shifts/${shiftId}/close`, body);
  }
  closedShifts(storeId: string) {
    return this.call('GET', `/shifts?storeId=${storeId}&status=closed`);
  }
  openShift(body: unknown) {
    return this.call('POST', '/shifts', body);
  }

  // -------------------------------------------------------- customers ----
  searchCustomers(search: string) {
    return this.call('GET', `/customers?search=${encodeURIComponent(search)}&status=active&limit=10`);
  }
  customerAddresses(customerId: string) {
    return this.call('GET', `/customer-addresses?customerId=${customerId}`);
  }
  familyGroup(customerId: string) {
    return this.call('GET', `/admin/customers/${customerId}/family-group`);
  }

  // ----------------------------------------------------------- orders ----
  createOrder(input: { customerId: string; storeId: string; addressId: string; quantity: number; idempotencyKey?: string }) {
    const units = Array.from({ length: input.quantity }, () => ({ length: 1, width: 1, instructions: PULSE.unitInstructions }));
    return this.call(
      'POST',
      '/orders',
      {
        customerId: input.customerId,
        storeId: input.storeId,
        orderType: 'store_dropoff',
        items: [{ serviceId: PULSE.serviceId, itemId: PULSE.itemId, quantity: input.quantity, units }],
        paymentIsOnAccount: false,
        deliveryType: 'standard',
        deliveryDate: deliveryDateIso(),
        deliveryAddressId: input.addressId,
      },
      { 'Idempotency-Key': input.idempotencyKey ?? randomUUID() },
    );
  }
  order(orderId: string) { return this.call('GET', `/orders/${orderId}`); }
  orderGarments(orderId: string) { return this.call('GET', `/orders/${orderId}/garments`); }
  orderPayments(orderId: string) { return this.call('GET', `/orders/${orderId}/payments`); }
  orderChallan(orderId: string) { return this.call('GET', `/orders/${orderId}/challan`); }
  orderActivityLog(orderId: string) { return this.call('GET', `/orders/${orderId}/activity-log`); }
  orderInvoice(orderId: string) { return this.call('GET', `/orders/${orderId}/invoice`); }
  orderCreditNote(orderId: string) { return this.call('GET', `/orders/${orderId}/credit-note`); }
  splitOrder(orderId: string, garmentIds: string[]) {
    return this.call('POST', `/orders/${orderId}/split`, {
      garmentIds, deliveryDate: deliveryDateIso(), applyDeliveryCharges: true, remarks: `${RUN_ID} split`,
    });
  }
  updateOrder(orderId: string, patch: Record<string, unknown>) {
    return this.call('PATCH', `/orders/${orderId}`, patch);
  }
  refundsDue(orderId: string) { return this.call('GET', `/orders/${orderId}/refunds-due`); }

  // ------------------------------------------------- invoice/payment ----
  // Handover without payment is disabled on press2india staging. The UI's "Invoice" + "Record Payment"
  // dialog calls exactly these endpoints (taken from the staging app bundle).
  generateInvoice(orderId: string) { return this.call('POST', `/orders/${orderId}/invoice/generate`); }
  recordPayment(orderId: string, amount: number, paymentMode: 'cash' = 'cash') {
    return this.call('POST', `/orders/${orderId}/payments`, { payment: { paymentMode, amount } });
  }

  /** Balance still due on the order (same source as the UI: GET /orders/{id} -> balanceDue). */
  async balanceDue(orderId: string): Promise<number> {
    const body = await this.json<any>(await this.order(orderId), 'GET /orders/{id} (balanceDue)');
    const due = Number(body?.balanceDue ?? body?.order?.balanceDue);
    return Number.isFinite(due) ? Math.max(0, due) : 0;
  }

  /**
   * Generates the invoice (if not already generated) and records a cash payment for the full balance due.
   * Returns what happened so specs can assert and report it.
   */
  async settleByCash(orderId: string): Promise<{ invoiceStatus: number; dueBefore: number; paid: number; dueAfter: number; paymentStatus?: number }> {
    const inv = await this.generateInvoice(orderId);
    if (![200, 201].includes(inv.status())) {
      // Already invoiced is fine; anything else is a real failure.
      const existing = await this.orderInvoice(orderId);
      if (existing.status() !== 200) await this.expectStatus(inv, [200, 201], 'POST /orders/{id}/invoice/generate');
    }
    const dueBefore = await this.balanceDue(orderId);
    let paymentStatus: number | undefined;
    if (dueBefore > 0) {
      const pay = await this.recordPayment(orderId, Number(dueBefore.toFixed(2)), 'cash');
      paymentStatus = pay.status();
      await this.expectStatus(pay, [200, 201], 'POST /orders/{id}/payments (cash)');
    }
    const dueAfter = await this.balanceDue(orderId);
    return { invoiceStatus: inv.status(), dueBefore, paid: dueBefore, dueAfter, paymentStatus };
  }
  /**
   * Order payment, exactly as the UI's Record Payment dialog sends it:
   *   wallet -> { walletAmount }, other modes -> { payment: { paymentMode, amount, transactionReference? } }.
   */
  payOrder(orderId: string, mode: PaymentMode, amount: number, reference?: string) {
    const body = mode === 'wallet'
      ? { walletAmount: amount }
      : { payment: { paymentMode: mode, amount, ...(reference ? { transactionReference: reference } : {}) } };
    return this.call('POST', `/orders/${orderId}/payments`, body);
  }

  // ------------------------------------------------------- wallet ----
  walletRecharge(customerId: string, amount: number, paymentMode: TopupMode, remarks: string, storeId?: string) {
    return this.call('POST', `/admin/customers/${customerId}/wallet/recharge`, {
      amount, paymentMode, remarks, ...(storeId ? { storeId } : {}),
    });
  }
  walletRechargeHistory(customerId: string) {
    return this.call('GET', `/admin/customers/${customerId}/wallet/recharge-history?limit=50&skip=0`);
  }
  customer(customerId: string) { return this.call('GET', `/customers/${customerId}`); }

  /** Wallet balance from the customer record (current staging API field: wallet.currentBalance). */
  async walletBalance(customerId: string): Promise<number> {
    const c = await this.json<any>(await this.customer(customerId), 'GET /customers/{id}');
    const v = c?.walletBalance ?? c?.wallet?.currentBalance ?? c?.wallet?.balance ?? c?.customer?.walletBalance ?? c?.master?.walletBalance;
    return Number(v ?? 0) || 0;
  }

  // -------------------------------------------------- returns ----
  /** "Request Item Return" (approval type return_item) on one garment. */
  requestGarmentReturn(garmentId: string, reason: string, handedBackNow = false) {
    return this.call('POST', `/garments/${garmentId}/action/return`, { reason: `${RUN_ID} ${reason}`, handedBackNow });
  }
  approvalRequests(query: string) { return this.call('GET', `/approval-requests?${query}`); }
  resolveApproval(requestId: string, action: string, comments: string) {
    return this.call('POST', `/approval-requests/${requestId}/resolve`, { action, comments: `${RUN_ID} ${comments}` });
  }
  salesReturnPreview(orderId: string, body: unknown) { return this.call('POST', `/orders/${orderId}/sales-return?preview=true`, body); }
  salesReturn(orderId: string, body: unknown) { return this.call('POST', `/orders/${orderId}/sales-return`, body); }
  orderSalesReturns(orderId: string) { return this.call('GET', `/orders/${orderId}/sales-returns`); }

  // ---------------------------------------------- petty cash ----
  pettyCashBalance(storeId: string) { return this.call('GET', `/petty-cash/balance?storeId=${storeId}`); }
  pettyCashRegisterEntries(storeId: string) { return this.call('GET', `/petty-cash/register-entries?storeId=${storeId}&limit=20&skip=0`); }
  createPettyCashRegisterEntry(body: unknown) { return this.call('POST', '/petty-cash/register-entries', body); }

  handover(orderId: string, collectorType = 'self') {
    return this.call('POST', `/orders/${orderId}/handover`, { collectorType });
  }
  handoverDetails(orderId: string) { return this.call('GET', `/orders/${orderId}/handover`); }

  // --------------------------------------------------------- garments ----
  garment(garmentId: string) { return this.call('GET', `/garments/${garmentId}`); }
  garmentProcessStatus(garmentId: string) { return this.call('GET', `/garments/${garmentId}/process-status`); }
  setGarmentStatus(garmentId: string, status: 'in_inspection' | 'in_process', remarks: string) {
    return this.call('POST', `/garments/${garmentId}/status`, { status, remarks: `${RUN_ID} ${remarks}` });
  }
  lookupGarment(gt: string) {
    return this.call('GET', `/garments/lookup?q=${encodeURIComponent(gt)}`);
  }
  fastTrackReady(garmentId: string, qrCode: string) {
    return this.call('POST', `/garments/${garmentId}/process/fast-track-ready`, { qrCode });
  }

  // -------------------------------------------------- composite steps ----

  /** Reads the order's Item column (garment list); accepts both array and {garments: []} shapes. */
  async listGarments(orderId: string): Promise<Garment[]> {
    const body = await this.json<any>(await this.orderGarments(orderId), 'GET /orders/{id}/garments');
    return (Array.isArray(body) ? body : body?.garments ?? []) as Garment[];
  }

  /**
   * Best-effort completion of a test-created order (no delete endpoint exists in the plan).
   * Moves remaining garments to ready and hands the order over. Returns the actions taken.
   */
  async completeOrderBestEffort(orderId: string): Promise<string[]> {
    const actions: string[] = [];
    try {
      for (const g of await this.listGarments(orderId)) {
        if (isPreInspection(g.status)) {
          await this.setGarmentStatus(g.id, 'in_inspection', 'cleanup inspected');
          actions.push(`${g.garmentTagNumber}: in_inspection`);
        }
        if (isPreInspection(g.status) || g.status === 'in_inspection') {
          await this.setGarmentStatus(g.id, 'in_process', 'cleanup processing');
          actions.push(`${g.garmentTagNumber}: in_process`);
        }
        if (g.status !== 'ready' && g.status !== 'delivered') {
          const r = await this.fastTrackReady(g.id, g.garmentTagNumber);
          actions.push(`${g.garmentTagNumber}: fast-track ${r.status()}`);
        }
      }
      await this.updateOrder(orderId, { deliveryMethod: 'store_pickup' });
      const settled = await this.settleByCash(orderId);
      actions.push(`invoice ${settled.invoiceStatus}, cash paid ${settled.paid}, due ${settled.dueAfter}`);
      const h = await this.handover(orderId);
      actions.push(`handover ${h.status()}`);
    } catch (e) {
      actions.push(`cleanup error: ${(e as Error).message.slice(0, 200)}`);
    }
    return actions;
  }
}
