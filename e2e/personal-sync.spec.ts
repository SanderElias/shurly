import { BrowserContext, Page, expect, test } from '@playwright/test';
import { InMemoryMqttTestBroker } from './mqtt-test-broker';

async function addBookmark(
  page: Page,
  data: { url: string; title: string; tags?: string; collectionLabel?: string },
): Promise<void> {
  await page.getByRole('button', { name: '+ Add link' }).click();
  await page.getByLabel('URL *').fill(data.url);
  await page.getByLabel('Title').fill(data.title);
  if (data.tags) {
    await page.getByLabel('Tags (comma-separated)').fill(data.tags);
  }
  if (data.collectionLabel) {
    await page
      .getByLabel('Include in collections')
      .getByRole('button', { name: data.collectionLabel, exact: true })
      .click();
  }
  await page.getByRole('button', { name: 'Save bookmark' }).click();
  await expect(page.getByRole('link', { name: data.title, exact: true })).toBeVisible();
}

async function createCollection(page: Page, name: string, description = ''): Promise<void> {
  await page.getByRole('button', { name: 'Create new collection' }).click();
  await page.getByLabel('Name *').fill(name);
  if (description) {
    await page.getByLabel('Description').fill(description);
  }
  await page.getByRole('button', { name: 'Create collection' }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  // Return to All bookmarks so subsequent adds start clean.
  await page.getByRole('button', { name: /All bookmarks/ }).click();
}

test.describe('3-way Personal Library P2P Sync', () => {
  test('converges bookmarks, tags, collections, edits, and deletions across 3 independent devices', async ({
    browser,
  }) => {
    const broker = new InMemoryMqttTestBroker();

    const contexts: BrowserContext[] = [];
    const pages: Page[] = [];

    try {
      for (let i = 0; i < 3; i++) {
        const ctx = await browser.newContext();
        await broker.attachContext(ctx);
        const page = await ctx.newPage();
        await page.goto('/');
        await expect(page.getByRole('button', { name: '+ Add link' })).toBeVisible();
        contexts.push(ctx);
        pages.push(page);
      }

      const [deviceA, deviceB, deviceC] = pages;

      // 1. Seed distinct local data on each of the 3 devices
      await createCollection(deviceA, 'Work', 'Work references');
      await addBookmark(deviceA, {
        url: 'https://angular.dev/overview',
        title: 'Angular Docs',
        tags: 'angular',
        collectionLabel: 'Work',
      });

      await addBookmark(deviceB, {
        url: 'https://open-props.style/',
        title: 'Open Props',
        tags: 'css',
      });

      await addBookmark(deviceC, {
        url: 'https://vitest.dev/',
        title: 'Vitest',
        tags: 'testing',
      });

      // 2. Device A opens a Personal Library sync room and gets an encrypted invite URL
      await deviceA.getByRole('link', { name: 'Sync', exact: true }).click();
      await deviceA.getByRole('button', { name: 'Start sync session' }).click();

      const inviteInput = deviceA.locator('#invite-link-input');
      await expect(inviteInput).toBeVisible();
      const inviteUrl = await inviteInput.inputValue();
      expect(inviteUrl).toContain('/sync#invite=');

      // Verify the QR code renders at full scannable size (never collapsed to 0px in flexbox)
      const qrSvg = deviceA.locator('app-qr-code svg');
      await expect(qrSvg).toBeVisible();
      const qrBox = await qrSvg.boundingBox();
      expect(qrBox?.width ?? 0).toBeGreaterThanOrEqual(150);
      expect(qrBox?.height ?? 0).toBeGreaterThanOrEqual(150);

      // 3. Device B and Device C both join the same encrypted room
      await deviceB.goto(inviteUrl);
      await deviceC.goto(inviteUrl);

      // Wait until all 3 devices have converged (each device receives the 2 bookmarks from the other 2 devices!)
      for (const dev of [deviceA, deviceB, deviceC]) {
        await expect(dev.locator('.stats-grid')).toContainText('Bookmarks added');
        await expect
          .poll(
            async () => {
              const dt = dev.locator('.stat-item', { hasText: 'Bookmarks added' }).locator('dd');
              return Number((await dt.textContent())?.trim() ?? '0');
            },
            { timeout: 30_000 },
          )
          .toBeGreaterThanOrEqual(2);
      }

      // Close the sync session cleanly on all 3 devices and verify their Libraries!
      for (const dev of [deviceA, deviceB, deviceC]) {
        await dev.getByRole('button', { name: 'End session' }).click();
        await dev.getByRole('link', { name: 'Library', exact: true }).click();

        await expect(dev.getByRole('link', { name: 'Angular Docs', exact: true })).toBeVisible();
        await expect(dev.getByRole('link', { name: 'Open Props', exact: true })).toBeVisible();
        await expect(dev.getByRole('link', { name: 'Vitest', exact: true })).toBeVisible();

        // Collection "Work" and regular tags synced across all 3 devices
        await expect(dev.locator('.collection-list')).toContainText('Work');
        await expect(dev.locator('.tag-cloud')).toContainText('angular');
        await expect(dev.locator('.tag-cloud')).toContainText('css');
        await expect(dev.locator('.tag-cloud')).toContainText('testing');
      }

      // 4. Round 2: Edit a bookmark and delete another on Device B, then 3-way sync again
      await deviceB.getByRole('button', { name: 'Edit Open Props' }).click();
      await deviceB.getByLabel('Title').fill('Open Props v2');
      await deviceB.getByRole('button', { name: 'Save changes' }).click();
      await expect(deviceB.getByRole('link', { name: 'Open Props v2', exact: true })).toBeVisible();

      await deviceB.getByRole('button', { name: 'Delete Vitest' }).click();
      await expect(deviceB.getByRole('link', { name: 'Vitest', exact: true })).toHaveCount(0);

      // Device B opens a new Personal Sync session; Device A and Device C join
      await deviceB.getByRole('link', { name: 'Sync', exact: true }).click();
      await deviceB.getByRole('button', { name: 'Start sync session' }).click();

      const round2Url = await deviceB.locator('#invite-link-input').inputValue();
      expect(round2Url).toContain('/sync#invite=');

      await deviceA.goto(round2Url);
      await deviceC.goto(round2Url);

      // Wait for Device A and Device C to receive the update & deletion
      for (const dev of [deviceA, deviceC]) {
        await expect
          .poll(
            async () => {
              const updatedText = await dev
                .locator('.stat-item', { hasText: 'Bookmarks updated' })
                .locator('dd')
                .textContent()
                .catch(() => '0');
              const deletedText = await dev
                .locator('.stat-item', { hasText: 'Bookmarks removed' })
                .locator('dd')
                .textContent()
                .catch(() => '0');
              return (
                Number(updatedText?.trim() ?? '0') >= 1 && Number(deletedText?.trim() ?? '0') >= 1
              );
            },
            { timeout: 30_000 },
          )
          .toBe(true);
      }

      // Verify final converged state across ALL 3 devices
      for (const dev of [deviceA, deviceB, deviceC]) {
        await dev.getByRole('button', { name: 'End session' }).click();
        await dev.getByRole('link', { name: 'Library', exact: true }).click();

        await expect(dev.getByRole('link', { name: 'Angular Docs', exact: true })).toBeVisible();
        await expect(dev.getByRole('link', { name: 'Open Props v2', exact: true })).toBeVisible();
        await expect(dev.getByRole('link', { name: 'Vitest', exact: true })).toHaveCount(0);
      }
    } finally {
      for (const ctx of contexts) {
        await ctx.close();
      }
    }
  });
});
