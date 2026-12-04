/**
 * Inspection screen (/dashboard/orders/inspection?scan={garmentId}), per PULSE-UI-MAP.md and the app bundle:
 * "Mark All Inspected (N)" then the "Send to Processing" action shown in the success alert
 * ("Order … is in inspection — move to processing when all items are inspected.").
 */
import { expect, type Page } from '@playwright/test';
import { UI_ORIGIN } from '../../helpers/pulse-config';

export class InspectionPage {
  constructor(private readonly page: Page) {}

  /** Direct route, used when the Manage Orders cell cannot be clicked. */
  async gotoForGarment(garmentId: string): Promise<void> {
    await this.page.goto(`${UI_ORIGIN}/dashboard/orders/inspection?scan=${encodeURIComponent(garmentId)}`, { waitUntil: 'domcontentloaded' });
  }

  /** Marks every item inspected; returns the count shown on the button. */
  async markAllInspected(): Promise<number> {
    const button = this.page.getByRole('button', { name: /^Mark All Inspected \(\d+\)$/ });
    await expect(button).toBeEnabled({ timeout: 30_000 });
    const count = Number((await button.innerText()).match(/\((\d+)\)/)?.[1] ?? 0);
    await button.click();
    return count;
  }

  async sendToProcessing(): Promise<void> {
    const send = this.page.getByRole('button', { name: 'Send to Processing' }).first();
    await expect(send).toBeEnabled({ timeout: 30_000 });
    await send.click();
    await expect(send).toBeHidden({ timeout: 30_000 });
  }
}
