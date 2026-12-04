/**
 * App shell actions. Logout (from the app bundle): a power-icon button with title "Logout" in the user section of
 * the side navigation, which is hidden while the navigation is collapsed; it opens "Confirm logout / Are you sure
 * you want to log out?" with a "Logout" button. Every wait is bounded.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { visibleWithin, type InterventionLog } from '../../helpers/pulse-ui';

export class AppShell {
  constructor(private readonly page: Page) {}

  private logoutControl(): Locator {
    return this.page.getByTitle('Logout').or(this.page.getByRole('button', { name: /^Logout$/ })).first();
  }

  /** Makes the Logout control visible: expand the collapsed navigation, then try hovering it. */
  private async revealLogout(log?: InterventionLog): Promise<boolean> {
    const control = this.logoutControl();
    if (await visibleWithin(control, 3_000)) return true;
    const nav = this.page.getByRole('navigation').first();
    const toggle = nav.getByRole('button').first(); // unnamed menu toggle at the top of the side navigation
    if (await visibleWithin(toggle, 3_000)) {
      await toggle.click({ timeout: 10_000 });
      log?.add('Navigation collapsed', 'expanded to reach Logout');
      if (await visibleWithin(control, 5_000)) return true;
    }
    await nav.hover({ timeout: 5_000 }).catch(() => undefined);
    return visibleWithin(control, 5_000);
  }

  async logout(log?: InterventionLog): Promise<void> {
    expect(await this.revealLogout(log), 'Logout control (power icon, title "Logout") found').toBe(true);
    await this.logoutControl().click({ timeout: 10_000 });
    const confirm = this.page.getByRole('dialog').filter({ hasText: /Confirm logout|Are you sure you want to log out/ });
    if (await visibleWithin(confirm, 5_000)) {
      log?.add('Confirm logout', 'Logout');
      await confirm.getByRole('button', { name: 'Logout' }).click({ timeout: 10_000 });
    }
    await expect(this.page).toHaveURL(/\/auth\/jwt\/login/, { timeout: 30_000 });
  }
}
