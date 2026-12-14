import { TestBed } from '@angular/core/testing';
import { LibraryStore } from './library-store';
import { getUsageSummary } from './models/bookmark.model';

describe('LibraryStore', () => {
  let store: LibraryStore;

  beforeEach(async () => {
    TestBed.configureTestingModule({});
    store = TestBed.inject(LibraryStore);
    await store.whenReady;
  });

  it('initializes with a persistent deviceId and ready state', () => {
    expect(store.ready()).toBe(true);
    expect(store.deviceId().length).toBeGreaterThan(0);
  });

  it('adds, updates, records usage, tracks removedTagIds, and soft-deletes bookmarks', async () => {
    const created = await store.addBookmark({
      url: 'angular.dev',
      title: 'Angular',
      description: 'Modern web framework',
      tags: ['Angular', '#Signals', 'angular'],
    });

    expect(created.url).toBe('https://angular.dev/');
    const resolvedLabels = store.resolveBookmarkTags(created).map((t) => t.label);
    expect(resolvedLabels).toEqual(['Angular', 'Signals']);
    expect(store.bookmarks().length).toBe(1);

    const signalsTagId = store.resolveBookmarkTags(created).find((t) => t.label === 'Signals')!.id;

    await store.recordUsage(created.id);
    await store.recordUsage(created.id);

    const updatedUsage = store.getBookmarkById(created.id)!;
    expect(getUsageSummary(updatedUsage, store.deviceId())).toEqual({
      byMe: 2,
      byOthers: 0,
      total: 2,
    });

    // Removing "Signals" records its ID in removedTagIds so peers cannot re-add it.
    const updated = (await store.updateBookmark(created.id, {
      url: 'https://angular.dev/overview',
      title: 'Angular Docs',
      description: 'Updated notes',
      tags: ['Angular', 'docs'],
    }))!;
    expect(updated.title).toBe('Angular Docs');
    expect(updated.removedTagIds).toContain(signalsTagId);

    // Re-adding "Signals" locally clears it from removedTagIds.
    const readded = (await store.updateBookmark(created.id, {
      url: 'https://angular.dev/overview',
      title: 'Angular Docs',
      description: 'Updated notes',
      tags: ['Angular', 'Signals'],
    }))!;
    expect(readded.removedTagIds).not.toContain(signalsTagId);

    await store.deleteBookmark(created.id);
    expect(store.bookmarks().length).toBe(0);
    expect(store.exportBackup().bookmarks[0].deletedAt).not.toBeNull();
  });

  it('treats collections as special tags (isCollection=true) attached directly to bookmarks', async () => {
    const collection = await store.addTag({
      label: 'Frontend',
      description: 'Web dev links',
      isCollection: true,
    });

    await store.addBookmark({
      url: 'https://angular.dev',
      title: 'Angular',
      description: '',
      tags: ['angular'],
      collectionIds: [collection.id],
    });
    await store.addBookmark({
      url: 'https://open-props.style',
      title: 'Open Props',
      description: '',
      tags: ['css'],
      collectionIds: [collection.id],
    });
    await store.addBookmark({
      url: 'https://example.com',
      title: 'Personal',
      description: '',
      tags: ['personal'],
    });

    expect(store.collections().map((c) => c.id)).toEqual([collection.id]);
    expect(store.tagBookmarkCounts().get(collection.id)).toBe(2);

    // Typing a new collection name directly in BookmarkDraft.collections creates it with isCollection=true
    const createdWithNewCol = await store.addBookmark({
      url: 'https://vitest.dev/',
      title: 'Vitest',
      description: '',
      tags: ['testing'],
      collections: ['Reading List'],
    });
    const readingList = store.collections().find((c) => c.label === 'Reading List');
    expect(readingList).toBeTruthy();
    expect(createdWithNewCol.tagIds).toContain(readingList!.id);
  });

  it('merges backups deterministically including per-device usage counters', async () => {
    const created = await store.addBookmark({
      url: 'https://open-props.style',
      title: 'Open Props',
      description: '',
      tags: ['css'],
    });
    await store.recordUsage(created.id);

    const backup = store.exportBackup();
    await store.importBackup({
      ...backup,
      bookmarks: [
        {
          ...backup.bookmarks[0],
          title: 'Open Props Design Tokens',
          updatedAt: backup.bookmarks[0].updatedAt + 5000,
          usage: {
            ...backup.bookmarks[0].usage,
            'remote-peer-1': 4,
          },
        },
      ],
    });

    const merged = store.getBookmarkById(created.id)!;
    expect(merged.title).toBe('Open Props Design Tokens');
    expect(getUsageSummary(merged, store.deviceId())).toEqual({
      byMe: 1,
      byOthers: 4,
      total: 5,
    });
  });

  it('skips duplicate normalized URLs during batch import', async () => {
    await store.addBookmark({
      url: 'https://angular.dev',
      title: 'Angular',
      description: '',
      tags: ['angular'],
    });

    const result = await store.importBookmarkDrafts([
      { url: 'https://angular.dev/', title: 'Dup', description: '', tags: [] },
      { url: 'https://open-props.style', title: 'Open Props', description: '', tags: ['css'] },
    ]);

    expect(result).toEqual({ added: 1, skipped: 1 });
    expect(store.bookmarks().length).toBe(2);
  });

  it('migrates and imports legacy v1 JSON backups seamlessly', async () => {
    const result = await store.importBackup({
      version: 1,
      exportedAt: 2000,
      deviceId: 'old-device',
      collections: [
        {
          id: 'col-v1',
          name: 'Work',
          description: 'Old work links',
          tags: ['angular'],
          createdAt: 1000,
          updatedAt: 1000,
          deletedAt: null,
        },
      ],
      bookmarks: [
        {
          id: 'bm-v1',
          url: 'https://angular.dev/',
          title: 'Angular',
          description: 'Docs',
          tags: ['angular', 'docs'],
          createdAt: 1100,
          updatedAt: 1100,
          deletedAt: null,
          usage: { 'old-device': 2 },
        },
      ],
    });

    expect(result.bookmarksMerged).toBe(1);
    expect(store.collections().map((c) => c.label)).toEqual(['Work']);
    expect(store.regularTags().map((t) => t.label)).toEqual(['angular', 'docs']);
    const bm = store.getBookmarkById('bm-v1')!;
    expect(bm.tagIds).toContain('col-v1');
  });
});
