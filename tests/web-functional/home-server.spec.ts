import { test, expect } from '@playwright/test';

/**
 * Home Server (home-server/) UI checks against a RUNNING instance.
 * Skipped unless pointed at one:
 *   $env:HOME_SERVER_URL = "http://127.0.0.1:18080"
 *   $env:HOME_ADMIN_USER = "admin"; $env:HOME_ADMIN_PASSWORD = "Admin1!"
 * See home-server/README.md for starting a local smoke instance.
 */
const base = process.env.HOME_SERVER_URL || '';
const adminUser = process.env.HOME_ADMIN_USER || 'admin';
const adminPassword = process.env.HOME_ADMIN_PASSWORD || '';

test.skip(!base || !adminPassword, 'HOME_SERVER_URL / HOME_ADMIN_PASSWORD not set');

test.describe('Home Server portal', () => {
  // Tests share one admin account and server state — run serially.
  test.describe.configure({ mode: 'serial' });

  // Self-cleaning: remove every pw* artifact this suite creates (users,
  // links, notes, broadcasts, uploaded files/folders) via the API, so runs
  // against a shared instance (UAT) leave no debris behind.
  test.afterAll(async ({ request }) => {
    if (!base || !adminPassword) return;
    const headers = { 'X-Home-App': '1' };
    const login = await request.post(`${base}/api/auth/login`, {
      data: { username: adminUser, password: adminPassword }, headers,
    });
    if (!login.ok()) return;

    const usersRes = await request.get(`${base}/api/admin/users`, { headers });
    if (usersRes.ok()) {
      const { users } = await usersRes.json();
      for (const u of users || []) {
        if (/^pw(viewer|temp|chrome)/.test(u.username)) {
          await request.delete(`${base}/api/admin/users/${encodeURIComponent(u.username)}`, { headers });
        }
      }
    }

    const linksRes = await request.get(`${base}/api/links`, { headers });
    if (linksRes.ok()) {
      const { links } = await linksRes.json();
      for (const l of links || []) {
        if (String(l.name || '').startsWith('pwlink')) {
          await request.delete(`${base}/api/links/${encodeURIComponent(l.id)}`, { headers });
        }
      }
    }

    for (const scope of ['personal', 'shared']) {
      const notesRes = await request.get(`${base}/api/notes?scope=${scope}`, { headers });
      if (!notesRes.ok()) continue;
      const { notes } = await notesRes.json();
      for (const n of notes || []) {
        if (String(n.title || '').startsWith('pw ')) {
          await request.delete(`${base}/api/notes/${encodeURIComponent(n.id)}`, { headers });
        }
      }
    }

    const notifRes = await request.get(`${base}/api/admin/notifications`, { headers });
    if (notifRes.ok()) {
      const { notifications } = await notifRes.json();
      for (const n of notifications || []) {
        if (String(n.title || '').startsWith('pw broadcast')) {
          await request.delete(`${base}/api/admin/notifications/${encodeURIComponent(n.id)}`, { headers });
        }
      }
    }

    const trashPaths: string[] = [];
    for (const dir of ['shared', 'photos']) {
      const listRes = await request.get(`${base}/api/files?path=${dir}`, { headers });
      if (!listRes.ok()) continue;
      const { entries } = await listRes.json();
      for (const en of entries || []) {
        if (/^pw(upload-|quick-|folder)/.test(en.name)) trashPaths.push(en.path);
      }
    }
    if (trashPaths.length) {
      await request.post(`${base}/api/files/trash`, { data: { paths: trashPaths }, headers });
      const trashRes = await request.get(`${base}/api/files/trash`, { headers });
      if (trashRes.ok()) {
        const { items } = await trashRes.json();
        for (const it of items || []) {
          if (/^pw(upload-|quick-|folder)/.test(it.name)) {
            await request.delete(`${base}/api/files/trash/${encodeURIComponent(it.id)}`, { headers });
          }
        }
      }
    }
  });
  test('sign-in reaches the portal with the Ecosystem tile', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await expect(page.getByRole('heading', { name: 'Home Server' })).toBeVisible();
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();

    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Automation Ecosystem' })).toBeVisible();
    await expect(page.getByText(/used of/)).toBeVisible();
    await expect(page.locator('#userChip')).toContainText(adminUser);
  });

  test('files: create folder and upload a small file', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    await page.getByRole('button', { name: 'Files', exact: true }).click();
    await page.locator('[data-open="shared"]').first().click();
    const folder = `pwfolder${Date.now()}`;
    await page.getByRole('button', { name: /New folder/ }).click();
    await page.locator('#actionInput').fill(folder);
    await page.locator('#actionConfirm').click();
    await expect(page.getByText(folder)).toBeVisible();

    const fileName = `pw-upload-${Date.now()}.txt`;
    await page.locator('#uploadInput').setInputFiles({
      name: fileName,
      mimeType: 'text/plain',
      buffer: Buffer.from('home server playwright upload'),
    });
    await expect(page.getByText(fileName)).toBeVisible();
    await expect(page.locator('#toast.error')).toBeHidden();
  });

  test('admin: create a viewer user from the UI', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    await page.getByRole('button', { name: 'Admin', exact: true }).click();
    const username = `pwviewer${Date.now()}`;
    await page.getByLabel(/Username \(min 5\)/).fill(username);
    await page.getByLabel('Temporary password').fill('Viewer1!');
    await page.locator('#newRole').selectOption('viewer');
    await page.getByRole('button', { name: 'Create user' }).click();

    await expect(page.locator('#usersTbody').getByText(username)).toBeVisible();
    await expect(page.locator('#usersTbody tr', { hasText: username }).getByText('must change password')).toBeVisible();
  });

  test('must-change user can sign in and change password in the browser (exam F-01)', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    await page.getByRole('button', { name: 'Admin', exact: true }).click();
    const username = `pwtemp${Date.now()}`;
    await page.getByLabel(/Username \(min 5\)/).fill(username);
    await page.getByLabel('Temporary password').fill('Temp123!');
    await page.locator('#newRole').selectOption('viewer');
    await page.getByRole('button', { name: 'Create user' }).click();
    await expect(page.locator('#usersTbody').getByText(username)).toBeVisible();

    await page.getByRole('button', { name: /Logout/ }).click();
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.locator('#password').fill('Temp123!');
    await page.getByRole('button', { name: 'Sign in' }).click();

    // Forced-change screen must be usable (regression: /app.js was gated out)
    await expect(page.locator('#cpNew')).toBeVisible();
    await page.locator('#cpCurrent').fill('Temp123!');
    await page.locator('#cpNew').fill('Mine2@x');
    await page.locator('#cpConfirm').fill('Mine2@x');
    await page.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${username}`, 'i'))).toBeVisible();
  });

  test('portal quick-upload drops a file straight into Photos', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    const fileName = `pw-quick-${Date.now()}.txt`;
    await page.locator('#uploadFab').click();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('[data-fab-dest="photos"]').click(),
    ]);
    await chooser.setFiles({ name: fileName, mimeType: 'text/plain', buffer: Buffer.from('quick upload') });
    await expect(page.getByText(/File uploaded successfully/)).toBeVisible();

    await page.locator('[data-area="photos"]').click();
    await expect(page.getByText(fileName)).toBeVisible();
  });

  test('admin can add and then edit a portal link', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    const name = `pwlink${Date.now()}`;
    await page.locator('#linkName').fill(name);
    await page.locator('#linkUrl').fill('http://127.0.0.1:9');
    await page.locator('#linkDesc').fill('spec link');
    await page.getByRole('button', { name: 'Add link' }).click();
    await expect(page.locator('.link-tile', { hasText: name })).toBeVisible();

    const renamed = `${name}-edited`;
    await page.locator('.link-tile', { hasText: name }).locator('[data-edit-link]').click();
    await page.locator('#lnName').fill(renamed);
    await page.locator('#actionConfirm').click();
    await expect(page.locator('.link-tile', { hasText: renamed })).toBeVisible();
  });

  test('admin Wi-Fi QR card renders after saving settings; notepad note flows', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    const saved = await page.evaluate(async () => {
      const r = await fetch('/api/settings/wifi', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Home-App': '1' },
        body: JSON.stringify({ ssid: 'SpecNet', password: 'SpecWifi1', security: 'WPA' }),
      });
      return r.ok;
    });
    expect(saved).toBeTruthy();
    await page.reload();
    await expect(page.locator('#wifiCard img.wifi-qr')).toBeVisible();

    await page.getByRole('button', { name: 'Notepad' }).click();
    const stamp = Date.now();
    await page.locator('#newNoteBtn').click();
    await page.locator('#noteTitle').fill(`pw personal ${stamp}`);
    await page.locator('#noteBody').fill('personal body text');
    await page.locator('#actionConfirm').click();
    await expect(page.getByText(`pw personal ${stamp}`)).toBeVisible();

    await page.locator('[data-notes-scope="shared"]').click();
    await page.locator('#newNoteBtn').click();
    await page.locator('#noteTitle').fill(`pw shared ${stamp}`);
    await page.locator('#noteBody').fill('shared body text');
    await page.locator('#noteScope').selectOption('shared');
    await page.locator('#actionConfirm').click();
    await expect(page.getByText(`pw shared ${stamp}`)).toBeVisible();
  });

  test('viewer chrome is restricted and broadcast reaches the bell', async ({ page }) => {
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();

    const stamp = Date.now();
    const username = `pwchrome${stamp}`;
    await page.getByRole('button', { name: 'Admin', exact: true }).click();
    await page.getByLabel(/Username \(min 5\)/).fill(username);
    await page.getByLabel('Temporary password').fill('Temp123!');
    await page.locator('#newRole').selectOption('viewer');
    await page.getByRole('button', { name: 'Create user' }).click();
    await expect(page.locator('#usersTbody').getByText(username)).toBeVisible();

    await page.getByRole('button', { name: 'Broadcasts' }).click();
    await page.locator('#ntTitle').fill(`pw broadcast ${stamp}`);
    await page.locator('#ntBody').fill('please read this');
    await page.locator('#ntLevel').selectOption('warn');
    await page.locator('#ntAudience').selectOption('viewer');
    await page.getByRole('button', { name: 'Broadcast', exact: true }).click();
    await expect(page.locator('#notifAdminList').getByText(`pw broadcast ${stamp}`)).toBeVisible();

    await page.getByRole('button', { name: /Logout/ }).click();
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.locator('#password').fill('Temp123!');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.locator('#cpCurrent').fill('Temp123!');
    await page.locator('#cpNew').fill('Mine2@x');
    await page.locator('#cpConfirm').fill('Mine2@x');
    await page.getByRole('button', { name: 'Change password' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${username}`, 'i'))).toBeVisible();

    // Role-based chrome: no Trash/Admin nav, no Wi-Fi card, no upload FAB.
    await expect(page.locator('#navTrash')).toBeHidden();
    await expect(page.locator('#navAdmin')).toBeHidden();
    await expect(page.locator('#wifiCard')).toBeHidden();
    await expect(page.locator('#uploadFabWrap')).toBeHidden();

    // Bell badge shows the broadcast; opening + marking read clears it.
    await expect(page.locator('#bellBadge')).toBeVisible();
    await page.locator('#bellBtn').click();
    await expect(page.locator('#notifList').getByText(`pw broadcast ${stamp}`)).toBeVisible();
    await page.locator('#notifMarkAll').click();
    await expect(page.locator('#bellBadge')).toBeHidden();
    await page.locator('#notifClose').click();

    // Share Wi-Fi tile is offered to viewers; Router Admin tile is admin-only.
    await expect(page.locator('[data-wifi-share]')).toBeVisible();
    await expect(page.locator('.link-tile', { hasText: 'Router Admin' })).toHaveCount(0);
    await page.locator('[data-wifi-share]').click();
    await expect(page.locator('#actionBody img.wifi-qr')).toBeVisible();
    await page.locator('#actionCancel').click();
  });

  test('mobile bottom nav replaces the top tabs', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/login.html`);
    await page.getByLabel('Username', { exact: true }).fill(adminUser);
    await page.locator('#password').fill(adminPassword);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText(new RegExp(`Good (morning|afternoon|evening), ${adminUser}`, 'i'))).toBeVisible();
    await expect(page.locator('.bottom-nav')).toBeVisible();
    await expect(page.locator('#mainNav')).toBeHidden();
    await page.locator('.bottom-nav [data-view="files"]').click();
    await expect(page.locator('#view-files:not([hidden])')).toBeVisible();
  });
});
