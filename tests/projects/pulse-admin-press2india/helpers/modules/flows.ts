/** Small compositions of modules used by many specs (each step still records its own case). */
import type { PaymentMode } from '../pulse-api';
import type { ScenarioContext } from './context';
import { createOrder, handover } from './order';
import { inspect, processToReady } from './processing';
import { generateInvoice, pay } from './payment';

/** create -> inspect -> process to ready */
export async function readyOrder(ctx: ScenarioContext, quantity = 2): Promise<void> {
  await createOrder(ctx, { quantity });
  await inspect(ctx);
  await processToReady(ctx);
}

/** invoice -> pay in full with `mode` -> hand over */
export async function payAndHandover(ctx: ScenarioContext, mode: PaymentMode, which: 'order' | 'subOrder' = 'order'): Promise<void> {
  await generateInvoice(ctx, which);
  await pay(ctx, mode, 'full', which);
  await handover(ctx, which);
}
