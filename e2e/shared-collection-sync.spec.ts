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
  await page.getByRole('button', { name: /All bookmarks/ }).click();
}

test.describe('3-way Shared Collection P2P Sync', () => {
  test('isolates private links, preserves personal renames & removedTagIds, and guards merges with 3-state review', async ({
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

      const [alice, bob, charlie] = pages;

      // 1. Seed Alice (shared collection + 1 shared link + 1 private link) and Bob (1 private link)
      await createCollection(alice, 'Frontend Gems', 'Curated web dev links');
      await addBookmark(alice, {
        url: 'https://angular.dev/guide/signals',
        title: 'Angular Signals',
        tags: 'angular',
        collectionLabel: 'Frontend Gems',
      });
      await addBookmark(alice, {
        url: 'https://bank.example/account',
        title: 'My Bank',
        tags: 'personal',
      });

      await addBookmark(bob, {
        url: 'https://bob.example/diary',
        title: 'Bob Secret',
        tags: 'diary',
      });

      // 2. Round 1: Alice shares "Frontend Gems"; Bob & Charlie join
      await alice.getByRole('link', { name: 'Sync', exact: true }).click();
      await alice.getByLabel(/Share a collection/).check();
      await alice.getByRole('button', { name: 'Start sync session' }).click();

      const round1Url = await alice.locator('#invite-link-input').inputValue();
      expect(round1Url).toContain('/sync#invite=');

      await bob.goto(round1Url);
      await charlie.goto(round1Url);

      // Both Bob and Charlie see "Angular Signals" in the review list (unchecked by default) and NEVER see "My Bank"
      for (const peer of [bob, charlie]) {
        const reviewList = peer.locator('.review-list');
        await expect(reviewList).toContainText('Angular Signals');
        await expect(reviewList).toContainText('angular.dev');
        await expect(reviewList.locator('.tag-list')).toContainText('angular');
        await expect(reviewList).not.toContainText('My Bank');

        const cb = reviewList.locator('input[type="checkbox"]').first();
        await expect(cb).not.toBeChecked();

        // Approve and merge
        await cb.check();
        await peer.getByRole('button', { name: 'Merge selected (1)' }).click();
        await expect(peer.locator('.review-list')).toHaveCount(0);
      }

      for (const dev of [alice, bob, charlie]) {
        await dev.getByRole('button', { name: 'End session' }).click();
        await dev.getByRole('link', { name: 'Library', exact: true }).click();
      }

      // 3. Verify collection recreated on Bob; Bob renames it personally, removes #angular locally, and adds a new link
      await expect(bob.locator('.collection-list')).toContainText('Frontend Gems');
      await bob
        .locator('.collection-list')
        .getByRole('button', { name: /Frontend Gems/ })
        .click();
      await bob.getByRole('button', { name: 'Edit', exact: true }).click();
      await bob.getByLabel('Name *').fill('Bob Frontend');
      await bob.getByRole('button', { name: 'Save changes' }).click();
      await expect(bob.getByRole('heading', { name: 'Bob Frontend', exact: true })).toBeVisible();

      // Bob removes #angular from Angular Signals (recorded in removedTagIds)
      await bob.getByRole('button', { name: 'Edit Angular Signals' }).click();
      await bob.getByLabel('Tags (comma-separated)').fill('');
      await bob.getByRole('button', { name: 'Save changes' }).click();

      // Bob adds a new link into Bob Frontend (same underlying Collection Tag UUID!)
      await bob.getByRole('button', { name: /All bookmarks/ }).click();
      await addBookmark(bob, {
        url: 'https://open-props.style/',
        title: 'Open Props',
        tags: 'css',
        collectionLabel: 'Bob Frontend',
      });

      // 4. Round 2: Bob (equal peer!) starts a room for "Bob Frontend"; Alice & Charlie join
      await bob.getByRole('link', { name: 'Sync', exact: true }).click();
      await bob.getByLabel(/Share a collection/).check();
      await bob.getByRole('button', { name: 'Start sync session' }).click();

      const round2Url = await bob.locator('#invite-link-input').inputValue();
      await alice.goto(round2Url);
      await charlie.goto(round2Url);

      // Alice & Charlie both receive "Open Props" (+ #css) unchecked, and NEVER see "Bob Secret"
      for (const peer of [alice, charlie]) {
        const reviewList = peer.locator('.review-list');
        await expect(reviewList).toContainText('Open Props');
        await expect(reviewList.locator('.tag-list')).toContainText('css');
        await expect(reviewList).not.toContainText('Bob Secret');

        await peer.getByRole('button', { name: 'Select all' }).click();
        await peer.getByRole('button', { name: 'Merge selected (1)' }).click();
        await expect(peer.locator('.review-list')).toHaveCount(0);
      }

      // Wait briefly for Bob's burst with Alice/Charlie to complete, then end Round 2
      await expect
        .poll(async () => bob.locator('.summary-scope').textContent())
        .toContain('burst sync');

      for (const dev of [alice, bob, charlie]) {
        await dev.getByRole('button', { name: 'End session' }).click();
        await dev.getByRole('link', { name: 'Library', exact: true }).click();
      }

      // Alice still sees her personal collection name "Frontend Gems" (not "Bob Frontend") + "Open Props"
      await expect(alice.locator('.collection-list')).toContainText('Frontend Gems');
      await expect(alice.locator('.collection-list')).not.toContainText('Bob Frontend');
      await expect(alice.getByRole('link', { name: 'Open Props', exact: true })).toBeVisible();

      // Bob's removedTagIds prevented angular from resurrecting on Angular Signals!
      const bobAngularCard = bob.locator('app-bookmark-card', { hasText: 'Angular Signals' });
      await expect(bobAngularCard.locator('.tag-list')).not.toContainText('angular');

      // 5. Round 3: Alice edits Open Props URL and deletes Angular Signals; Charlie verifies visual Changed diff + 3-state cycle
      await alice.getByRole('button', { name: 'Edit Open Props' }).click();
      await alice.getByLabel('URL *').fill('https://open-props.style/v2');
      await alice.getByRole('button', { name: 'Save changes' }).click();

      await alice.getByRole('button', { name: 'Delete Angular Signals' }).click();
      await expect(alice.getByRole('link', { name: 'Angular Signals', exact: true })).toHaveCount(
        0,
      );

      await alice.getByRole('link', { name: 'Sync', exact: true }).click();
      await alice.getByLabel(/Share a collection/).check();
      await alice.getByRole('button', { name: 'Start sync session' }).click();
      const round3Url = await alice.locator('#invite-link-input').inputValue();

      await charlie.goto(round3Url);

      const charlieReview = charlie.locator('.review-list');
      await expect(charlieReview).toContainText('Open Props');
      await expect(charlieReview).toContainText('Changed');
      await expect(charlieReview).toContainText('Previous URL: https://open-props.style/');
      await expect(charlieReview).toContainText('Angular Signals');
      await expect(charlieReview).toContainText('Removed');

      // Verify 3-state selection button: Select additions & edits -> Include removals -> Select none
      const cycleBtn = charlie.locator('.review-card button.btn-ghost');
      await expect(cycleBtn).toHaveText('Select additions & edits');

      await cycleBtn.click();
      await expect(cycleBtn).toHaveText('Include removals');
      await expect(charlie.getByRole('button', { name: 'Merge selected (1)' })).toBeVisible();

      await cycleBtn.click();
      await expect(cycleBtn).toHaveText('Select none');
      await expect(charlie.getByRole('button', { name: 'Merge selected (2)' })).toBeVisible();

      await cycleBtn.click();
      await expect(cycleBtn).toHaveText('Select additions & edits');

      // Accept ONLY additions & edits (skipping the removal!)
      await cycleBtn.click();
      await charlie.getByRole('button', { name: 'Merge selected (1)' }).click();

      await charlie.getByRole('button', { name: 'End session' }).click();
      await alice.getByRole('button', { name: 'End session' }).click();
      await charlie.getByRole('link', { name: 'Library', exact: true }).click();

      // Charlie got the updated URL for Open Props AND kept Angular Signals!
      await expect(charlie.getByRole('link', { name: 'Open Props', exact: true })).toHaveAttribute(
        'href',
        'https://open-props.style/v2',
      );
      await expect(
        charlie.getByRole('link', { name: 'Angular Signals', exact: true }),
      ).toBeVisible();
    } finally {
      for (const ctx of contexts) {
        await ctx.close();
      }
    }
  });
});
