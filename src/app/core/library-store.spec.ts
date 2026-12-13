import { TestBed } from '@angular/core/testing';
import { LibraryStore } from './library-store';
import { getUsageSummary } from './models/bookmark.model';
import { bookmarkMatchesCollection } from './models/collection.model';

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

  it('adds, updates, records usage, and soft-deletes bookmarks', async () => {
    const created = await store.addBookmark({
      url: 'angular.dev',
      title: 'Angular',
      description: 'Modern web framework',
      tags: ['Angular', '#Signals', 'angular'],
    });

    expect(created.url).toBe('https://angular.dev/');
    expect(created.tags).toEqual(['angular', 'signals']);
    expect(store.bookmarks().length).toBe(1);

    await store.recordUsage(created.id);
    await store.recordUsage(created.id);

    const updatedUsage = store.getBookmarkById(created.id)!;
    expect(getUsageSummary(updatedUsage, store.deviceId())).toEqual({
      byMe: 2,
      byOthers: 0,
      total: 2,
    });

    await store.updateBookmark(created.id, {
      url: 'https://angular.dev/overview',
      title: 'Angular Docs',
      description: 'Updated notes',
      tags: ['angular', 'docs'],
    });
    expect(store.getBookmarkById(created.id)?.title).toBe('Angular Docs');

    await store.deleteBookmark(created.id);
    expect(store.bookmarks().length).toBe(0);
    // Tombstone preserved in backup export for P2P sync
    expect(store.exportBackup().bookmarks[0].deletedAt).not.toBeNull();
  });

  it('matches bookmarks to collections using OR logic across tags', async () => {
    const a = await store.addBookmark({
      url: 'https://angular.dev',
      title: 'Angular',
      description: '',
      tags: ['angular'],
    });
    const b = await store.addBookmark({
      url: 'https://open-props.style',
      title: 'Open Props',
      description: '',
      tags: ['css'],
    });
    const c = await store.addBookmark({
      url: 'https://example.com',
      title: 'Other',
      description: '',
      tags: ['cooking'],
    });

    const collection = await store.addCollection({
      name: 'Frontend',
      description: 'Web dev links',
      tags: ['angular', 'css'],
      shareMode: 'collaborative',
    });

    expect(bookmarkMatchesCollection(a, collection)).toBe(true);
    expect(bookmarkMatchesCollection(b, collection)).toBe(true);
    expect(bookmarkMatchesCollection(c, collection)).toBe(false);
    expect(store.collectionBookmarkCounts().get(collection.id)).toBe(2);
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
});
