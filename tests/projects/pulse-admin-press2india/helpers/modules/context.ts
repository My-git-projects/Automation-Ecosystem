/**
 * Scenario context: the data one module hands to the next (customer, store, order, garments, payments...).
 * Every module takes the context, does one job, updates the context and records a dashboard case.
 * A context can be saved as JSON and loaded by a later run, so a module can continue an earlier scenario.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CreatedOrder, Garment, PulseApi } from '../pulse-api';
import { RUN_ID } from '../pulse-config';
import { recordCase, type CaseMeta } from '../pulse-reporting';

export interface PaymentRecord { mode: string; amount: number; status: number }

export interface ScenarioContext {
  runId: string;
  /** Prefix for dashboard case IDs, e.g. "S01" -> "S01:ORD-001". Empty in single-module specs. */
  scenarioId: string;
  api: PulseApi;
  storeId: string;
  shiftId?: string;
  customer: { id: string; addressId: string; label: string };
  order?: CreatedOrder;
  /** Garments that still belong to `order` (after a split, the moved ones go to `subOrder`). */
  garments: Garment[];
  subOrder?: CreatedOrder;
  payments: PaymentRecord[];
  /** Orders this scenario created; the createdOrders fixture completes any left unfinished. */
  created: Set<string>;
  notes: string[];
}

export function newContext(input: {
  api: PulseApi; storeId: string; customer: ScenarioContext['customer']; created: Set<string>; scenarioId?: string;
}): ScenarioContext {
  return { runId: RUN_ID, scenarioId: input.scenarioId ?? '', api: input.api, storeId: input.storeId,
    customer: input.customer, garments: [], payments: [], created: input.created, notes: [] };
}

/** Records a dashboard case, prefixed with the scenario id when the module runs inside a scenario. */
export async function record(ctx: ScenarioContext, meta: CaseMeta): Promise<void> {
  await recordCase({ ...meta, caseId: ctx.scenarioId ? `${ctx.scenarioId}:${meta.caseId}` : meta.caseId });
}

export function requireOrder(ctx: ScenarioContext): CreatedOrder {
  if (!ctx.order) throw new Error('This module needs an order: run createOrder() first (or load a saved context).');
  return ctx.order;
}

const CONTEXT_DIR = path.join(process.cwd(), 'test-results', 'scenario-context');

/** Saves ids (no secrets, no customer search values) so another run can continue the scenario. */
export function saveContext(ctx: ScenarioContext, name: string): string {
  fs.mkdirSync(CONTEXT_DIR, { recursive: true });
  const file = path.join(CONTEXT_DIR, `${name}.json`);
  const { api: _api, created, ...rest } = ctx;
  fs.writeFileSync(file, JSON.stringify({ ...rest, created: [...created] }, null, 2));
  return file;
}

export function loadContext(name: string, api: PulseApi, created: Set<string>): ScenarioContext | undefined {
  const file = path.join(CONTEXT_DIR, `${name}.json`);
  if (!fs.existsSync(file)) return undefined;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const id of data.created ?? []) created.add(id);
  return { ...data, api, created };
}
