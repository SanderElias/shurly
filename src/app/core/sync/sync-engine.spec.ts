import { Bookmark } from '../models/bookmark.model';
import { Collection } from '../models/collection.model';
import { SyncSnapshot } from '../models/sync.model';
import { extractSyncSnapshot, mergeSyncSnapshot } from './sync-engine';

function makeBookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: overrides.id ?? 'bm-1',
    url: overrides.url ?? 'https://angular.dev/',
    title: overrides.title ?? 'Angular',
    description: overrides.description ?? '',
    tags: overrides.tags ?? ['angular'],
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    deletedAt: overrides.deletedAt ?? null,
    usage: overrides.usage ?? {},
  };
}

function makeCollection(overrides: Partial<Collection> = {}): Collection {
  return {
    id: overrides.id ?? 'col-1',
    name: overrides.name ?? 'Frontend',
    description: overrides.description ?? 'Web dev gems',
    tags: overrides.tags ?? ['angular', 'css'],
    shareMode: overrides.shareMode ?? 'collaborative',
    ownerId: overrides.ownerId ?? 'device-owner',
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    deletedAt: overrides.deletedAt ?? null,
  };
}

describe('sync-engine', () => {
  it('merges personal libraries with LWW timestamps, tombstones, and G-Counter usage', () => {
    const localState = {
      bookmarks: [
        makeBookmark({
          id: 'bm-shared',
          title: 'Older Title',
          updatedAt: 1000,
          usage: { 'device-a': 3, 'device-b': 1 },
        }),
        makeBookmark({
          id: 'bm-deleted-remotely',
          title: 'To Be Deleted',
          updatedAt: 1000,
        }),
      ],
      collections: [makeCollection({ id: 'col-1', updatedAt: 1000 })],
    };

    const incoming: SyncSnapshot = {
      version: 1,
      scope: { kind: 'personal' },
      senderDeviceId: 'device-b',
      sentAt: 2000,
      bookmarks: [
        makeBookmark({
          id: 'bm-shared',
          title: 'Newer Title',
          updatedAt: 2000,
          usage: { 'device-a': 1, 'device-b': 5 },
        }),
        makeBookmark({
          id: 'bm-deleted-remotely',
          title: 'To Be Deleted',
          updatedAt: 2000,
          deletedAt: 2000,
        }),
        makeBookmark({
          id: 'bm-new',
          url: 'https://open-props.style/',
          title: 'Open Props',
          tags: ['css'],
          updatedAt: 1500,
        }),
      ],
      collections: [makeCollection({ id: 'col-2', name: 'Design', tags: ['css'], ownerId: 'device-b' })],
    };

    const result = mergeSyncSnapshot(localState, incoming, { kind: 'personal' }, 'device-a');

    expect(result.summary.bookmarksAdded).toBe(1);
    expect(result.summary.bookmarksUpdated).toBe(1);
    expect(result.summary.bookmarksDeleted).toBe(1);
    expect(result.summary.collectionsAdded).toBe(1);
    expect(result.summary.rejectedCount).toBe(0);

    const shared = result.bookmarks.find((b) => b.id === 'bm-shared')!;
    expect(shared.title).toBe('Newer Title');
    expect(shared.usage).toEqual({ 'device-a': 3, 'device-b': 5 });

    const deleted = result.bookmarks.find((b) => b.id === 'bm-deleted-remotely')!;
    expect(deleted.deletedAt).toBe(2000);
  });

  it('strictly isolates collection snapshots so private bookmarks never leak', () => {
    const state = {
      bookmarks: [
        makeBookmark({ id: 'bm-match', tags: ['angular'] }),
        makeBookmark({ id: 'bm-private', url: 'https://bank.example/', tags: ['finance'] }),
        makeBookmark({ id: 'bm-deleted-match', tags: ['css'], deletedAt: 1500, updatedAt: 1500 }),
      ],
      collections: [
        makeCollection({ id: 'col-fe', tags: ['angular', 'css'] }),
        makeCollection({ id: 'col-private', name: 'Private', tags: ['finance'] }),
      ],
    };

    const snapshot = extractSyncSnapshot(
      state,
      { kind: 'collection', collectionId: 'col-fe' },
      'device-owner',
    );

    expect(snapshot.collections.map((c) => c.id)).toEqual(['col-fe']);
    expect(snapshot.bookmarks.map((b) => b.id).sort()).toEqual(['bm-deleted-match', 'bm-match']);
  });

  it('rejects non-owner tag-rule edits while allowing collaborative bookmark contributions', () => {
    const collection = makeCollection({
      id: 'col-fe',
      tags: ['angular', 'css'],
      shareMode: 'collaborative',
      ownerId: 'device-owner',
      updatedAt: 1000,
    });

    const localState = {
      bookmarks: [makeBookmark({ id: 'bm-1', tags: ['angular'] })],
      collections: [collection],
    };

    const incomingFromCollaborator: SyncSnapshot = {
      version: 1,
      scope: { kind: 'collection', collectionId: 'col-fe' },
      senderDeviceId: 'device-peer',
      sentAt: 3000,
      collections: [
        // Unauthorized attempt by non-owner to alter tags and shareMode
        makeCollection({
          id: 'col-fe',
          tags: ['hacked'],
          shareMode: 'readonly',
          ownerId: 'device-peer',
          updatedAt: 3000,
        }),
        // Out-of-scope extra collection
        makeCollection({ id: 'col-other', name: 'Other', tags: ['other'] }),
      ],
      bookmarks: [
        // Valid collaborative addition carrying collection tag 'css'
        makeBookmark({ id: 'bm-collab', url: 'https://open-props.style/', tags: ['css'] }),
        // Out-of-scope bookmark lacking any collection tag -> must be rejected
        makeBookmark({ id: 'bm-offtopic', url: 'https://cats.example/', tags: ['cats'] }),
      ],
    };

    const result = mergeSyncSnapshot(
      localState,
      incomingFromCollaborator,
      { kind: 'collection', collectionId: 'col-fe' },
      'device-owner',
    );

    // Collection definition remains protected
    const mergedCol = result.collections.find((c) => c.id === 'col-fe')!;
    expect(mergedCol.tags).toEqual(['angular', 'css']);
    expect(mergedCol.shareMode).toBe('collaborative');
    expect(mergedCol.ownerId).toBe('device-owner');
    expect(result.collections.find((c) => c.id === 'col-other')).toBeUndefined();

    // Valid collaborative bookmark accepted, off-topic bookmark rejected
    expect(result.bookmarks.some((b) => b.id === 'bm-collab')).toBe(true);
    expect(result.bookmarks.some((b) => b.id === 'bm-offtopic')).toBe(false);
    expect(result.summary.bookmarksAdded).toBe(1);
    expect(result.summary.rejectedCount).toBe(3); // mutated col + extra col + off-topic bookmark
  });

  it('enforces read-only collection mode against non-owners while still merging usage counts', () => {
    const collection = makeCollection({
      id: 'col-ro',
      tags: ['angular'],
      shareMode: 'readonly',
      ownerId: 'device-owner',
    });

    const localState = {
      bookmarks: [
        makeBookmark({
          id: 'bm-1',
          title: 'Original Title',
          tags: ['angular'],
          updatedAt: 1000,
          usage: { 'device-owner': 2 },
        }),
      ],
      collections: [collection],
    };

    const incomingFromReader: SyncSnapshot = {
      version: 1,
      scope: { kind: 'collection', collectionId: 'col-ro' },
      senderDeviceId: 'device-reader',
      sentAt: 5000,
      collections: [collection],
      bookmarks: [
        makeBookmark({
          id: 'bm-1',
          title: 'Tampered Title',
          tags: ['angular'],
          updatedAt: 5000,
          usage: { 'device-owner': 2, 'device-reader': 4 },
        }),
        makeBookmark({
          id: 'bm-unauthorized-add',
          url: 'https://spam.example/',
          tags: ['angular'],
          updatedAt: 5000,
        }),
      ],
    };

    const result = mergeSyncSnapshot(
      localState,
      incomingFromReader,
      { kind: 'collection', collectionId: 'col-ro' },
      'device-owner',
    );

    const existing = result.bookmarks.find((b) => b.id === 'bm-1')!;
    expect(existing.title).toBe('Original Title');
    expect(existing.usage).toEqual({ 'device-owner': 2, 'device-reader': 4 });
    expect(result.bookmarks.some((b) => b.id === 'bm-unauthorized-add')).toBe(false);
    expect(result.summary.rejectedCount).toBe(2);
  });
});
