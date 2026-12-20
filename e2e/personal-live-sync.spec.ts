import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BrowserContext, Page, expect, test } from '@playwright/test';
import { InMemoryMqttTestBroker } from './mqtt-test-broker';

interface SyncPeerDaemonLike {
  start(): Promise<void>;
  close(): void;
}

async function createSyncPeerDaemon(options: {
  vaults: { secret: string; role: string }[];
  dataDir: string;
  logger: { info(): void; warn(): void; error(): void };
  createWebSocket: (url: string, protocols?: string[]) => unknown;
}): Promise<SyncPeerDaemonLike> {
  const serverUrl = pathToFileURL(path.resolve(__dirname, '../extras/sync-peer/server.mjs')).href;
  const mod = await (Function('u', 'return import(u)')(serverUrl) as Promise<{
    SyncPeerDaemon: new (opts: typeof options) => SyncPeerDaemonLike;
  }>);
  return new mod.SyncPeerDaemon(options);
}

async function addBookmark(
  page: Page,
  data: { url: string; title: string; tags?: string },
): Promise<void> {
  await page.getByRole('button', { name: '+ Add link' }).click();
  await page.getByLabel('URL *').fill(data.url);
  await page.getByLabel('Title').fill(data.title);
  if (data.tags) {
    await page.getByLabel('Tags (comma-separated)').fill(data.tags);
  }
  await page.getByRole('button', { name: 'Save bookmark' }).click();
  await expect(page.getByRole('link', { name: data.title, exact: true })).toBeVisible();
}

test.describe('Personal Live Sync Server (Async & Live E2EE Vault)', () => {
  test('syncs bookmarks across two devices via the standalone Node.js sync peer even when one device was offline', async ({
    browser,
  }) => {
    const broker = new InMemoryMqttTestBroker();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shurly-live-sync-e2e-'));
    const secret = 'e2e-personal-live-sync-secret-0123456789abcdef';

    const daemon = await createSyncPeerDaemon({
      vaults: [{ secret, role: 'personal' }],
      dataDir,
      logger: { info() {}, warn() {}, error() {} },
      createWebSocket: broker.createNodeWebSocketFactory(),
    });

    const contexts: BrowserContext[] = [];

    try {
      await daemon.start();

      // 1. Device A adds a bookmark and configures Personal Sync Server on the Tools page
      const ctxA = await browser.newContext();
      await broker.attachContext(ctxA);
      contexts.push(ctxA);
      const pageA = await ctxA.newPage();
      await pageA.goto('/');
      await expect(pageA.getByRole('button', { name: '+ Add link' })).toBeVisible();

      await addBookmark(pageA, {
        url: 'https://angular.dev/guide/signals',
        title: 'Angular Signals Guide',
        tags: 'angular',
      });

      await pageA.getByRole('link', { name: /Tools/ }).click();
      const syncCardA = pageA.locator('#personal-sync');
      await expect(syncCardA).toBeVisible();
      await syncCardA.getByLabel('Personal sync secret (or pairing link)').fill(secret);
      await syncCardA.getByRole('button', { name: 'Save', exact: true }).click();

      await expect(syncCardA).toContainText('Synced', { timeout: 20_000 });
      await expect(pageA.locator('.live-sync-pill')).toContainText('Synced');

      // Close Device A completely to prove asynchronous catch-up via the home peer!
      await pageA.close();

      // 2. Device B opens the pairing link on /tools#live-sync=<secret> while Device A is closed
      const ctxB = await browser.newContext();
      await broker.attachContext(ctxB);
      contexts.push(ctxB);
      const pageB = await ctxB.newPage();
      await pageB.goto(`/tools#live-sync=${secret}`);

      const syncCardB = pageB.locator('#personal-sync');
      await expect(syncCardB).toContainText('Pairing link detected.');
      await syncCardB.getByRole('button', { name: /Pair & enable/ }).click();

      // URL fragment should be scrubbed immediately after detection
      expect(pageB.url()).not.toContain('#live-sync=');
      await expect(syncCardB).toContainText('Synced', { timeout: 20_000 });

      // Device B immediately has Device A's bookmark even though Device A was offline!
      await pageB.getByRole('link', { name: 'Library', exact: true }).click();
      await expect(
        pageB.getByRole('link', { name: 'Angular Signals Guide', exact: true }),
      ).toBeVisible({ timeout: 15_000 });

      // 3. Device B adds a new bookmark; wait for debounced live push to the home peer
      await addBookmark(pageB, {
        url: 'https://playwright.dev/',
        title: 'Playwright Docs',
        tags: 'testing',
      });
      await expect(pageB.locator('.live-sync-pill')).toContainText('Synced', { timeout: 20_000 });
      await pageB.waitForTimeout(2500);
      await expect(pageB.locator('.live-sync-pill')).toContainText('Synced', { timeout: 20_000 });

      // 4. Device A comes back online (reopens) and automatically receives Device B's bookmark
      const pageA2 = await ctxA.newPage();
      await pageA2.goto('/');
      await expect(pageA2.locator('.live-sync-pill')).toContainText('Synced', { timeout: 20_000 });
      await expect(pageA2.getByRole('link', { name: 'Playwright Docs', exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        pageA2.getByRole('link', { name: 'Angular Signals Guide', exact: true }),
      ).toBeVisible();
    } finally {
      daemon.close();
      for (const ctx of contexts) {
        await ctx.close();
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
