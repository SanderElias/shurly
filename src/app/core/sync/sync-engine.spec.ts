import { Bookmark } from '../models/bookmark.model';
import { SyncSnapshot } from '../models/sync.model';
import { Tag } from '../models/tag.model';
import {
  computeScopeStateHash,
  computeSyncReviewDiff,
  extractSyncSnapshot,
  mergeSyncSnapshot,
} from './sync-engine';

function makeTag(overrides: Partial<Tag> = {}): Tag {
  return {
    id: overrides.id ?? 'tag-1',
    label: overrides.label ?? 'angular',
    description: overrides.description ?? '',
    isCollection: overrides.isCollection ?? false,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    deletedAt: overrides.deletedAt ?? null,
  };
}

function makeBookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: overrides.id ?? 'bm-1',
    url: overrides.url ?? 'https://angular.dev/',
    title: overrides.title ?? 'Angular',
    description: overrides.description ?? '',
    tagIds: overrides.tagIds ?? ['tag-1'],
    removedTagIds: overrides.removedTagIds ?? [],
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
    deletedAt: overrides.deletedAt ?? null,
    usage: overrides.usage ?? {},
  };
}

describe('sync-engine', () => {
  it('merges personal libraries with LWW timestamps, tombstones, tags, and G-Counter usage', () => {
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
      tags: [makeTag({ id: 'tag-1', label: 'angular', updatedAt: 1000 })],
    };

    const incoming: SyncSnapshot = {
      version: 2,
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
          tagIds: ['tag-2'],
          updatedAt: 1500,
        }),
      ],
      tags: [makeTag({ id: 'tag-2', label: 'Design', isCollection: true })],
    };

    const result = mergeSyncSnapshot(localState, incoming, { kind: 'personal' });

    expect(result.summary.bookmarksAdded).toBe(1);
    expect(result.summary.bookmarksUpdated).toBe(1);
    expect(result.summary.bookmarksDeleted).toBe(1);
    expect(result.summary.tagsAdded).toBe(1);
    expect(result.summary.rejectedCount).toBe(0);

    const shared = result.bookmarks.find((b) => b.id === 'bm-shared')!;
    expect(shared.title).toBe('Newer Title');
    expect(shared.usage).toEqual({ 'device-a': 3, 'device-b': 5 });

    const deleted = result.bookmarks.find((b) => b.id === 'bm-deleted-remotely')!;
    expect(deleted.deletedAt).toBe(2000);
  });

  it('strictly isolates collection snapshots to bookmarks carrying collectionId and their referenced tags', () => {
    const colTag = makeTag({ id: 'col-fe', label: 'Frontend', isCollection: true });
    const cssTag = makeTag({ id: 'tag-css', label: 'css' });
    const privTag = makeTag({ id: 'tag-priv', label: 'personal' });

    const state = {
      bookmarks: [
        makeBookmark({ id: 'bm-match', tagIds: ['col-fe', 'tag-css'] }),
        makeBookmark({ id: 'bm-private', url: 'https://bank.example/', tagIds: ['tag-priv'] }),
      ],
      tags: [colTag, cssTag, privTag],
    };

    const snapshot = extractSyncSnapshot(
      state,
      { kind: 'collection', collectionId: 'col-fe' },
      'device-a',
    );

    expect(snapshot.bookmarks.map((b) => b.id)).toEqual(['bm-match']);
    expect(snapshot.tags.map((t) => t.id).sort()).toEqual(['col-fe', 'tag-css']);
  });

  it('keeps local tag labels personal and merges peer tags add-only while respecting removedTagIds', () => {
    const localCol = makeTag({
      id: 'col-fe',
      label: 'My Personal Name',
      description: 'My notes',
      isCollection: true,
      updatedAt: 1000,
    });
    const localKeepTag = makeTag({ id: 'tag-keep', label: 'local-only' });

    const localState = {
      bookmarks: [
        makeBookmark({
          id: 'bm-1',
          tagIds: ['col-fe', 'tag-keep'],
          removedTagIds: ['tag-blocked'],
          updatedAt: 1000,
        }),
      ],
      tags: [localCol, localKeepTag],
    };

    const incoming: SyncSnapshot = {
      version: 2,
      scope: { kind: 'collection', collectionId: 'col-fe', collectionLabel: 'Peer Name' },
      senderDeviceId: 'device-peer',
      sentAt: 5000,
      tags: [
        makeTag({ id: 'col-fe', label: 'Peer Name', description: 'Peer desc', isCollection: true, updatedAt: 5000 }),
        makeTag({ id: 'tag-new', label: 'signals', description: 'Angular signals' }),
        makeTag({ id: 'tag-blocked', label: 'unwanted' }),
      ],
      bookmarks: [
        makeBookmark({
          id: 'bm-1',
          title: 'Updated Title',
          // Peer removed tag-keep, added tag-new, and still carries tag-blocked
          tagIds: ['col-fe', 'tag-new', 'tag-blocked'],
          updatedAt: 5000,
        }),
        // Out-of-scope bookmark lacking col-fe must be rejected
        makeBookmark({ id: 'bm-offtopic', url: 'https://cats.example/', tagIds: ['tag-new'] }),
      ],
    };

    const result = mergeSyncSnapshot(localState, incoming, {
      kind: 'collection',
      collectionId: 'col-fe',
    });

    // Personal label & description for col-fe are NEVER overwritten by peer
    const mergedCol = result.tags.find((t) => t.id === 'col-fe')!;
    expect(mergedCol.label).toBe('My Personal Name');
    expect(mergedCol.description).toBe('My notes');

    // New tag from peer is added locally
    const addedTag = result.tags.find((t) => t.id === 'tag-new')!;
    expect(addedTag.label).toBe('signals');
    expect(addedTag.description).toBe('Angular signals');

    // Bookmark keeps local tag-keep, adds tag-new, and refuses to resurrect tag-blocked
    const mergedBm = result.bookmarks.find((b) => b.id === 'bm-1')!;
    expect(mergedBm.tagIds).toContain('col-fe');
    expect(mergedBm.tagIds).toContain('tag-keep');
    expect(mergedBm.tagIds).toContain('tag-new');
    expect(mergedBm.tagIds).not.toContain('tag-blocked');

    expect(result.bookmarks.some((b) => b.id === 'bm-offtopic')).toBe(false);
    expect(result.summary.rejectedCount).toBe(1);
  });

  it('computes human-readable review diffs with resolved tag labels and punycode detection', () => {
    const colTag = makeTag({ id: 'col-fe', label: 'Frontend', isCollection: true });
    const cssTag = makeTag({ id: 'tag-css', label: 'css' });

    const localState = {
      bookmarks: [
        makeBookmark({
          id: 'bm-existing',
          url: 'https://angular.dev/overview',
          title: 'Angular Overview',
          tagIds: ['col-fe'],
          updatedAt: 1000,
        }),
      ],
      tags: [colTag],
    };

    const incoming: SyncSnapshot = {
      version: 2,
      scope: { kind: 'collection', collectionId: 'col-fe' },
      senderDeviceId: 'device-peer',
      sentAt: 3000,
      tags: [colTag, cssTag],
      bookmarks: [
        makeBookmark({
          id: 'bm-existing',
          url: 'https://evil.example/phish',
          title: 'Angular Docs',
          tagIds: ['col-fe'],
          updatedAt: 3000,
        }),
        makeBookmark({
          id: 'bm-new-puny',
          url: 'https://xn--ngular-example.com/guide/signals%20demo',
          title: 'Lookalike',
          tagIds: ['col-fe', 'tag-css'],
          updatedAt: 2500,
        }),
      ],
    };

    const diff = computeSyncReviewDiff(localState, incoming, {
      kind: 'collection',
      collectionId: 'col-fe',
    });

    expect(diff.items.length).toBe(2);

    const changed = diff.items.find((i) => i.id === 'bm-existing')!;
    expect(changed.kind).toBe('changed');
    expect(changed.urlChanged).toBe(true);
    expect(changed.previous?.url).toBe('https://angular.dev/overview');
    expect(changed.readableHost).toBe('evil.example');

    const added = diff.items.find((i) => i.id === 'bm-new-puny')!;
    expect(added.kind).toBe('new');
    expect(added.isPunycode).toBe(true);
    expect(added.readablePath).toBe('/guide/signals demo');
    expect(added.tagLabels).toEqual(['Frontend', 'css']);
  });

  it('computes deterministic scope state hashes that ignore out-of-scope bookmarks', () => {
    const col = makeTag({ id: 'col-fe', label: 'Frontend', isCollection: true });
    const base = {
      bookmarks: [makeBookmark({ id: 'bm-1', tagIds: ['col-fe'], updatedAt: 1000 })],
      tags: [col],
    };
    const withPrivate = {
      bookmarks: [
        ...base.bookmarks,
        makeBookmark({ id: 'bm-priv', url: 'https://bank.example/', tagIds: ['tag-priv'] }),
      ],
      tags: [col, makeTag({ id: 'tag-priv', label: 'private' })],
    };

    const h1 = computeScopeStateHash(base, { kind: 'collection', collectionId: 'col-fe' });
    const h2 = computeScopeStateHash(withPrivate, { kind: 'collection', collectionId: 'col-fe' });
    expect(h1).toBe(h2);

    const hPersonal1 = computeScopeStateHash(base, { kind: 'personal' });
    const hPersonal2 = computeScopeStateHash(withPrivate, { kind: 'personal' });
    expect(hPersonal1).not.toBe(hPersonal2);
  });
});
