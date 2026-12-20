import { Bookmark, hashText } from '../models/bookmark.model';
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
    ...(overrides.descriptionUpdatedAt !== undefined
      ? { descriptionUpdatedAt: overrides.descriptionUpdatedAt }
      : {}),
    ...(overrides.descriptionPrevHash !== undefined
      ? { descriptionPrevHash: overrides.descriptionPrevHash }
      : {}),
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
    ...(overrides.imageUrl ? { imageUrl: overrides.imageUrl } : {}),
    ...(overrides.iconUrl ? { iconUrl: overrides.iconUrl } : {}),
    ...(overrides.fieldUpdatedAt ? { fieldUpdatedAt: overrides.fieldUpdatedAt } : {}),
    ...(overrides.tagUpdatedAt ? { tagUpdatedAt: overrides.tagUpdatedAt } : {}),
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
        makeTag({
          id: 'col-fe',
          label: 'Peer Name',
          description: 'Peer desc',
          isCollection: true,
          updatedAt: 5000,
        }),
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

  it('deduplicates shared collection sync by normalized URL and lowercase tag label without promoting or overwriting descriptions', () => {
    const localRegularAngular = makeTag({
      id: 'local-tag-angular',
      label: 'Angular',
      description: '',
      isCollection: false,
    });
    const localWorkRegular = makeTag({
      id: 'local-tag-work',
      label: 'work',
      description: 'My work tag',
      isCollection: false,
    });

    const localState = {
      bookmarks: [
        makeBookmark({
          id: 'local-bm-1',
          url: 'https://angular.dev/',
          title: 'My Angular Title',
          description: '',
          tagIds: ['local-tag-angular'],
          updatedAt: 1000,
          usage: { 'dev-me': 2 },
        }),
        makeBookmark({
          id: 'local-bm-2',
          url: 'https://open-props.style/',
          title: 'My Open Props',
          description: 'Keep my existing note',
          tagIds: [],
          updatedAt: 1000,
        }),
        makeBookmark({
          id: 'local-bm-deleted',
          url: 'https://deleted.example/',
          title: 'Deleted Link',
          deletedAt: 1500,
          updatedAt: 1500,
        }),
      ],
      tags: [localRegularAngular, localWorkRegular],
    };

    const incoming: SyncSnapshot = {
      version: 2,
      scope: { kind: 'collection', collectionId: 'peer-col-work', collectionLabel: 'Work' },
      senderDeviceId: 'dev-peer',
      sentAt: 5000,
      tags: [
        makeTag({
          id: 'peer-col-work',
          label: 'Work',
          description: 'Peer work desc',
          isCollection: true,
        }),
        makeTag({
          id: 'peer-tag-angular',
          label: 'angular',
          description: 'Framework docs',
          isCollection: true, // Must NOT promote local regular tag!
        }),
        makeTag({
          id: 'peer-tag-signals',
          label: 'signals',
          description: 'Reactive primitives',
        }),
      ],
      bookmarks: [
        // Same URL as local-bm-1 with different ID -> must merge, NOT duplicate
        makeBookmark({
          id: 'peer-bm-1',
          url: 'https://angular.dev',
          title: 'Peer Title Ignored',
          description: 'Filled because local was empty',
          tagIds: ['peer-col-work', 'peer-tag-angular', 'peer-tag-signals'],
          usage: { 'dev-peer': 4 },
          updatedAt: 5000,
        }),
        // Same URL as local-bm-2 -> must NOT overwrite non-empty local description
        makeBookmark({
          id: 'peer-bm-2',
          url: 'https://open-props.style/',
          title: 'Peer Open Props',
          description: 'Peer description should not overwrite',
          tagIds: ['peer-col-work'],
          updatedAt: 5000,
        }),
        // Locally deleted URL -> must STAY deleted
        makeBookmark({
          id: 'peer-bm-deleted',
          url: 'https://deleted.example/',
          title: 'Try Resurrect',
          tagIds: ['peer-col-work'],
          updatedAt: 5000,
        }),
      ],
    };

    const result = mergeSyncSnapshot(localState, incoming, {
      kind: 'collection',
      collectionId: 'peer-col-work',
      collectionLabel: 'Work',
    });

    // No duplicate bookmarks created for angular.dev or open-props.style
    const activeBms = result.bookmarks.filter((b) => b.deletedAt === null);
    expect(activeBms.map((b) => b.id).sort()).toEqual(['local-bm-1', 'local-bm-2']);

    // Deleted URL stayed deleted
    expect(result.bookmarks.some((b) => b.id === 'peer-bm-deleted')).toBe(false);
    expect(result.bookmarks.find((b) => b.id === 'local-bm-deleted')?.deletedAt).toBe(1500);

    // local-bm-1 kept local title, filled empty description, mapped tags to local IDs + added signals
    const bm1 = result.bookmarks.find((b) => b.id === 'local-bm-1')!;
    expect(bm1.title).toBe('My Angular Title');
    expect(bm1.description).toBe('Filled because local was empty');
    expect(bm1.tagIds).toContain('local-tag-angular');
    expect(bm1.tagIds).toContain('local-tag-work');
    expect(bm1.tagIds).toContain('peer-tag-signals');
    expect(bm1.tagIds).not.toContain('peer-tag-angular');
    expect(bm1.usage).toEqual({ 'dev-me': 2, 'dev-peer': 4 });

    // local-bm-2 kept its existing description
    const bm2 = result.bookmarks.find((b) => b.id === 'local-bm-2')!;
    expect(bm2.description).toBe('Keep my existing note');

    // Tags: no duplicate angular or work tags; casing & isCollection preserved (NO promotion!)
    const activeTags = result.tags.filter((t) => t.deletedAt === null);
    expect(activeTags.map((t) => t.label).sort()).toEqual(['Angular', 'signals', 'work']);

    const mergedAngular = activeTags.find((t) => t.id === 'local-tag-angular')!;
    expect(mergedAngular.label).toBe('Angular');
    expect(mergedAngular.isCollection).toBe(false);
    expect(mergedAngular.description).toBe('Framework docs'); // filled because local was empty

    const mergedWork = activeTags.find((t) => t.id === 'local-tag-work')!;
    expect(mergedWork.label).toBe('work');
    expect(mergedWork.isCollection).toBe(false); // NOT promoted!
    expect(mergedWork.description).toBe('My work tag'); // NOT overwritten!
  });

  it('never leaks private usageEvents or personalDeviceIds in shared collection snapshots', () => {
    const col = makeTag({ id: 'col-fe', label: 'Frontend', isCollection: true });
    const state = {
      bookmarks: [makeBookmark({ id: 'bm-1', tagIds: ['col-fe'], usage: {} })],
      tags: [col],
      usageEvents: [
        { id: 'ev-1', bookmarkId: 'bm-1', deviceId: 'dev-laptop', usedAt: 1000 },
        { id: 'ev-2', bookmarkId: 'bm-1', deviceId: 'dev-laptop', usedAt: 2000 },
      ],
      personalDeviceIds: ['dev-laptop', 'dev-phone'],
    };

    const sharedSnap = extractSyncSnapshot(
      state,
      { kind: 'collection', collectionId: 'col-fe' },
      'dev-laptop',
    );
    expect(sharedSnap.usageEvents).toBeUndefined();
    expect(sharedSnap.personalDeviceIds).toBeUndefined();
    // Aggregate total per device IS shared for usedByOthers counting
    expect(sharedSnap.bookmarks[0].usage).toEqual({ 'dev-laptop': 2 });

    const personalSnap = extractSyncSnapshot(state, { kind: 'personal' }, 'dev-laptop');
    expect(personalSnap.usageEvents?.length).toBe(2);
    expect(personalSnap.personalDeviceIds).toEqual(['dev-laptop', 'dev-phone']);
  });

  it('deduplicates personal sync deterministically, merges per-field LWW, and safely merges concurrent descriptions (Option 2)', () => {
    const baseDesc = 'Initial note';
    const localState = {
      bookmarks: [
        // Independent URL collision (different IDs on laptop vs phone)
        makeBookmark({
          id: 'bm-laptop-dup',
          url: 'https://angular.dev/',
          title: 'Angular Laptop',
          description: 'Laptop note',
          tagIds: ['tag-laptop-ang'],
          createdAt: 1000,
          updatedAt: 2000,
          fieldUpdatedAt: { url: 1000, title: 2000, description: 2000 },
          tagUpdatedAt: { 'tag-laptop-ang': 2000 },
        }),
        // Same ID edited concurrently: laptop changed title + desc, phone changed tags + desc
        makeBookmark({
          id: 'bm-concurrent',
          url: 'https://vitest.dev/',
          title: 'Vitest Updated On Laptop',
          description: 'Laptop concurrent edit',
          tagIds: ['tag-laptop-ang'],
          createdAt: 1000,
          updatedAt: 3000,
          fieldUpdatedAt: {
            url: 1000,
            title: 3000,
            description: 3000,
            descriptionPrevHash: hashText(baseDesc),
          },
          tagUpdatedAt: { 'tag-laptop-ang': 1000 },
        }),
        // Same ID single-device fast-forward description edit
        makeBookmark({
          id: 'bm-fastforward',
          url: 'https://playwright.dev/',
          title: 'Playwright',
          description: baseDesc,
          tagIds: [],
          createdAt: 1000,
          updatedAt: 1000,
          fieldUpdatedAt: { url: 1000, title: 1000, description: 1000 },
        }),
      ],
      tags: [makeTag({ id: 'tag-laptop-ang', label: 'Angular', createdAt: 1000, updatedAt: 1000 })],
      usageEvents: [
        { id: 'ev-l1', bookmarkId: 'bm-laptop-dup', deviceId: 'dev-laptop', usedAt: 1500 },
      ],
      personalDeviceIds: ['dev-laptop'],
    };

    const incoming: SyncSnapshot = {
      version: 2,
      scope: { kind: 'personal' },
      senderDeviceId: 'dev-phone',
      sentAt: 4000,
      tags: [
        makeTag({ id: 'tag-phone-ang', label: 'angular', createdAt: 1500, updatedAt: 1500 }),
        makeTag({ id: 'tag-phone-css', label: 'css', createdAt: 2000, updatedAt: 2000 }),
      ],
      bookmarks: [
        makeBookmark({
          id: 'bm-phone-dup',
          url: 'https://angular.dev',
          title: 'Angular Phone',
          description: 'Phone note',
          tagIds: ['tag-phone-ang', 'tag-phone-css'],
          createdAt: 1500,
          updatedAt: 2500,
          fieldUpdatedAt: { url: 1500, title: 1500, description: 2500 },
          tagUpdatedAt: { 'tag-phone-ang': 1500, 'tag-phone-css': 2500 },
        }),
        makeBookmark({
          id: 'bm-concurrent',
          url: 'https://vitest.dev/',
          title: 'Vitest Old Title',
          description: 'Phone concurrent edit',
          tagIds: ['tag-phone-ang', 'tag-phone-css'],
          createdAt: 1000,
          updatedAt: 3500,
          fieldUpdatedAt: {
            url: 1000,
            title: 1000,
            description: 3500,
            descriptionPrevHash: hashText(baseDesc),
          },
          tagUpdatedAt: { 'tag-phone-ang': 1000, 'tag-phone-css': 3500 },
        }),
        makeBookmark({
          id: 'bm-fastforward',
          url: 'https://playwright.dev/',
          title: 'Playwright',
          description: 'Cleanly updated on phone',
          tagIds: [],
          createdAt: 1000,
          updatedAt: 3200,
          fieldUpdatedAt: {
            url: 1000,
            title: 1000,
            description: 3200,
            descriptionPrevHash: hashText(baseDesc),
          },
        }),
      ],
      usageEvents: [
        { id: 'ev-p1', bookmarkId: 'bm-phone-dup', deviceId: 'dev-phone', usedAt: 2600 },
      ],
      personalDeviceIds: ['dev-phone'],
    };

    const result = mergeSyncSnapshot(localState, incoming, { kind: 'personal' });

    // Personal device IDs unioned
    expect(result.personalDeviceIds.sort()).toEqual(['dev-laptop', 'dev-phone']);

    // Lowercase tag collision collapsed to canonical oldest ID ('tag-laptop-ang')
    const activeTags = result.tags.filter((t) => t.deletedAt === null);
    expect(activeTags.map((t) => t.id).sort()).toEqual(['tag-laptop-ang', 'tag-phone-css']);

    // URL collision collapsed to canonical oldest ID ('bm-laptop-dup') with both notes & tags preserved
    const activeBms = result.bookmarks.filter((b) => b.deletedAt === null);
    expect(activeBms.map((b) => b.id).sort()).toEqual([
      'bm-concurrent',
      'bm-fastforward',
      'bm-laptop-dup',
    ]);
    const mergedDup = activeBms.find((b) => b.id === 'bm-laptop-dup')!;
    expect(mergedDup.description).toBe('Laptop note\n\n---\n\nPhone note');
    expect([...mergedDup.tagIds].sort()).toEqual(['tag-laptop-ang', 'tag-phone-css']);

    // Usage event from discarded phone duplicate was rewritten to canonical 'bm-laptop-dup'!
    const phoneEv = result.usageEvents.find((e) => e.id === 'ev-p1')!;
    expect(phoneEv.bookmarkId).toBe('bm-laptop-dup');
    expect(mergedDup.usage).toEqual({ 'dev-laptop': 1, 'dev-phone': 1 });

    // Per-field LWW: Laptop title + Phone tag BOTH survived, and concurrent descriptions concatenated cleanly
    const concurrent = activeBms.find((b) => b.id === 'bm-concurrent')!;
    expect(concurrent.title).toBe('Vitest Updated On Laptop');
    expect([...concurrent.tagIds].sort()).toEqual(['tag-laptop-ang', 'tag-phone-css']);
    expect(concurrent.description).toBe('Laptop concurrent edit\n\n---\n\nPhone concurrent edit');

    // Single-device fast-forward edit replaced cleanly with NO `---` separator
    const ff = activeBms.find((b) => b.id === 'bm-fastforward')!;
    expect(ff.description).toBe('Cleanly updated on phone');
  });

  it('fills empty imageUrl/iconUrl only on shared collection sync and applies per-field LWW on personal sync', () => {
    const col = makeTag({ id: 'col-fe', label: 'Frontend', isCollection: true });
    const sharedResult = mergeSyncSnapshot(
      {
        bookmarks: [
          makeBookmark({
            id: 'bm-no-img',
            url: 'https://angular.dev/',
            tagIds: ['col-fe'],
          }),
          makeBookmark({
            id: 'bm-has-img',
            url: 'https://open-props.style/',
            imageUrl: 'https://open-props.style/local.png',
            tagIds: ['col-fe'],
          }),
        ],
        tags: [col],
      },
      {
        version: 2,
        scope: { kind: 'collection', collectionId: 'col-fe' },
        senderDeviceId: 'peer',
        sentAt: 5000,
        tags: [col],
        bookmarks: [
          makeBookmark({
            id: 'peer-bm-1',
            url: 'https://angular.dev/',
            imageUrl: 'https://angular.dev/og.png',
            iconUrl: 'https://angular.dev/favicon.ico',
            tagIds: ['col-fe'],
            updatedAt: 5000,
          }),
          makeBookmark({
            id: 'peer-bm-2',
            url: 'https://open-props.style/',
            imageUrl: 'https://evil.example/override.png',
            tagIds: ['col-fe'],
            updatedAt: 5000,
          }),
        ],
      },
      { kind: 'collection', collectionId: 'col-fe' },
    );

    expect(sharedResult.bookmarks.find((b) => b.id === 'bm-no-img')?.imageUrl).toBe(
      'https://angular.dev/og.png',
    );
    expect(sharedResult.bookmarks.find((b) => b.id === 'bm-no-img')?.iconUrl).toBe(
      'https://angular.dev/favicon.ico',
    );
    // Existing local imageUrl must NEVER be overwritten in shared sync
    expect(sharedResult.bookmarks.find((b) => b.id === 'bm-has-img')?.imageUrl).toBe(
      'https://open-props.style/local.png',
    );
  });

  it('distinguishes personal state hashes when LWW metadata or per-device usage differs despite identical visible fields', () => {
    const scope = { kind: 'personal' as const };
    const baseTag = makeTag({
      id: 'tag-1',
      label: 'angular',
      description: 'Framework notes',
      createdAt: 1000,
      updatedAt: 2000,
      descriptionUpdatedAt: 2000,
      descriptionPrevHash: hashText('Old framework notes'),
    });
    const baseBm = makeBookmark({
      id: 'bm-1',
      url: 'https://angular.dev/',
      title: 'Angular',
      description: 'Docs',
      tagIds: ['tag-1'],
      removedTagIds: [],
      createdAt: 1000,
      updatedAt: 2000,
      usage: { 'dev-a': 2, 'dev-b': 1 },
      fieldUpdatedAt: {
        url: 2000,
        title: 2000,
        description: 2000,
        descriptionPrevHash: hashText('Old docs'),
        imageUrl: 2000,
        iconUrl: 2000,
      },
      tagUpdatedAt: { 'tag-1': 2000 },
    });
    const baseState = {
      bookmarks: [baseBm],
      tags: [baseTag],
      usageEvents: [],
      personalDeviceIds: ['dev-a', 'dev-b'],
    };
    const baseHash = computeScopeStateHash(baseState, scope);

    // Different removedTagIds
    expect(
      computeScopeStateHash(
        {
          ...baseState,
          bookmarks: [
            {
              ...baseBm,
              removedTagIds: ['tag-removed'],
              tagUpdatedAt: { 'tag-1': 2000, 'tag-removed': 1900 },
            },
          ],
        },
        scope,
      ),
    ).not.toBe(baseHash);

    // Different fieldUpdatedAt timestamps (title, url, description, imageUrl, iconUrl)
    for (const field of ['url', 'title', 'description', 'imageUrl', 'iconUrl'] as const) {
      expect(
        computeScopeStateHash(
          {
            ...baseState,
            bookmarks: [
              {
                ...baseBm,
                fieldUpdatedAt: { ...baseBm.fieldUpdatedAt, [field]: 1500 },
              },
            ],
          },
          scope,
        ),
      ).not.toBe(baseHash);
    }

    // Different bookmark descriptionPrevHash
    expect(
      computeScopeStateHash(
        {
          ...baseState,
          bookmarks: [
            {
              ...baseBm,
              fieldUpdatedAt: {
                ...baseBm.fieldUpdatedAt,
                descriptionPrevHash: hashText('Different prev docs'),
              },
            },
          ],
        },
        scope,
      ),
    ).not.toBe(baseHash);

    // Different tagUpdatedAt
    expect(
      computeScopeStateHash(
        {
          ...baseState,
          bookmarks: [{ ...baseBm, tagUpdatedAt: { 'tag-1': 1500 } }],
        },
        scope,
      ),
    ).not.toBe(baseHash);

    // Different tag descriptionUpdatedAt
    expect(
      computeScopeStateHash(
        {
          ...baseState,
          tags: [{ ...baseTag, descriptionUpdatedAt: 1500 }],
        },
        scope,
      ),
    ).not.toBe(baseHash);

    // Different tag descriptionPrevHash
    expect(
      computeScopeStateHash(
        {
          ...baseState,
          tags: [{ ...baseTag, descriptionPrevHash: hashText('Different prev tag desc') }],
        },
        scope,
      ),
    ).not.toBe(baseHash);

    // Different per-device usage distribution with identical total (3)
    expect(
      computeScopeStateHash(
        {
          ...baseState,
          bookmarks: [{ ...baseBm, usage: { 'dev-a': 1, 'dev-b': 2 } }],
        },
        scope,
      ),
    ).not.toBe(baseHash);

    // Canonical normalization: zero usage entries, unsorted tagIds/removedTagIds, and omitted timestamps matching updatedAt hash identically
    const normalizedA = {
      bookmarks: [
        makeBookmark({
          id: 'bm-norm',
          tagIds: ['tag-b', 'tag-a'],
          removedTagIds: ['tag-y', 'tag-x'],
          updatedAt: 2000,
          usage: { 'dev-b': 1, 'dev-a': 2, 'dev-zero': 0 },
        }),
      ],
      tags: [makeTag({ id: 'tag-a', updatedAt: 2000 })],
    };
    const normalizedB = {
      bookmarks: [
        makeBookmark({
          id: 'bm-norm',
          tagIds: ['tag-a', 'tag-b'],
          removedTagIds: ['tag-x', 'tag-y'],
          updatedAt: 2000,
          usage: { 'dev-a': 2, 'dev-b': 1 },
          fieldUpdatedAt: {
            url: 2000,
            title: 2000,
            description: 2000,
            imageUrl: 2000,
            iconUrl: 2000,
          },
          tagUpdatedAt: { 'tag-a': 2000, 'tag-b': 2000, 'tag-x': 2000, 'tag-y': 2000 },
        }),
      ],
      tags: [makeTag({ id: 'tag-a', updatedAt: 2000, descriptionUpdatedAt: 2000 })],
    };
    expect(computeScopeStateHash(normalizedA, scope)).toBe(
      computeScopeStateHash(normalizedB, scope),
    );
  });

  it('converges to the exact same personal computeScopeStateHash after bidirectional merge of divergent snapshots', () => {
    const scope = { kind: 'personal' as const };
    const baseDesc = 'Initial shared note';

    const stateA = {
      bookmarks: [
        // Independent URL collision with partial fieldUpdatedAt and local usage event
        makeBookmark({
          id: 'bm-laptop-dup',
          url: 'https://angular.dev/',
          title: 'Angular Laptop',
          description: 'Laptop note',
          imageUrl: 'https://angular.dev/laptop.png',
          tagIds: ['tag-laptop-ang', 'tag-shared'],
          removedTagIds: ['tag-old'],
          createdAt: 1000,
          updatedAt: 2000,
          usage: { 'dev-laptop': 2, 'dev-zero': 0 },
          fieldUpdatedAt: { url: 1000, title: 2000, description: 2000, imageUrl: 2000 },
          tagUpdatedAt: { 'tag-laptop-ang': 2000, 'tag-shared': 1800, 'tag-old': 1900 },
        }),
        // Same ID with concurrent edits, equal-timestamp image/icon tie, and divergent tag add/remove
        makeBookmark({
          id: 'bm-concurrent',
          url: 'https://vitest.dev/',
          title: 'Vitest Updated On Laptop',
          description: 'Laptop concurrent edit',
          imageUrl: 'https://vitest.dev/a.png',
          iconUrl: 'https://vitest.dev/a.ico',
          tagIds: ['tag-laptop-ang', 'tag-a-only'],
          removedTagIds: ['tag-removed-on-a'],
          createdAt: 1000,
          updatedAt: 3000,
          usage: { 'dev-laptop': 4 },
          fieldUpdatedAt: {
            url: 1000,
            title: 3000,
            description: 3000,
            descriptionPrevHash: hashText(baseDesc),
            imageUrl: 3000,
            iconUrl: 3000,
          },
          tagUpdatedAt: { 'tag-laptop-ang': 1000, 'tag-a-only': 2900, 'tag-removed-on-a': 3000 },
        }),
        // Same ID with identical text and equal timestamp but different descriptionPrevHash
        makeBookmark({
          id: 'bm-same-desc-tie',
          url: 'https://playwright.dev/',
          title: 'Playwright',
          description: 'Same text',
          tagIds: ['tag-shared'],
          createdAt: 1000,
          updatedAt: 2500,
          fieldUpdatedAt: {
            url: 1000,
            title: 1000,
            description: 2500,
            descriptionPrevHash: hashText('prev-a'),
          },
        }),
      ],
      tags: [
        makeTag({
          id: 'tag-laptop-ang',
          label: 'Angular',
          description: 'Laptop tag desc',
          createdAt: 1000,
          updatedAt: 2000,
          descriptionUpdatedAt: 2000,
        }),
        makeTag({
          id: 'tag-shared',
          label: 'shared',
          description: 'Same tag note',
          createdAt: 1000,
          updatedAt: 2200,
          descriptionUpdatedAt: 2200,
          descriptionPrevHash: hashText('tag-prev-a'),
        }),
      ],
      usageEvents: [
        { id: 'ev-l1', bookmarkId: 'bm-laptop-dup', deviceId: 'dev-laptop', usedAt: 1500 },
      ],
      personalDeviceIds: ['dev-laptop'],
    };

    const stateB = {
      bookmarks: [
        makeBookmark({
          id: 'bm-phone-dup',
          url: 'https://angular.dev',
          title: 'Angular Phone',
          description: 'Phone note',
          imageUrl: 'https://angular.dev/phone.png',
          tagIds: ['tag-phone-ang', 'tag-phone-css'],
          removedTagIds: [],
          createdAt: 1500,
          updatedAt: 2500,
          usage: {},
          fieldUpdatedAt: { url: 1500, title: 1500, description: 2500, imageUrl: 2000 },
          tagUpdatedAt: { 'tag-phone-ang': 1500, 'tag-phone-css': 2500 },
        }),
        makeBookmark({
          id: 'bm-concurrent',
          url: 'https://vitest.dev/',
          title: 'Vitest Old Title',
          description: 'Phone concurrent edit',
          imageUrl: 'https://vitest.dev/b.png',
          iconUrl: 'https://vitest.dev/b.ico',
          tagIds: ['tag-phone-ang', 'tag-phone-css', 'tag-removed-on-a'],
          removedTagIds: ['tag-a-only'],
          createdAt: 1000,
          updatedAt: 3500,
          usage: { 'dev-phone': 3 },
          fieldUpdatedAt: {
            url: 1000,
            title: 1000,
            description: 3500,
            descriptionPrevHash: hashText(baseDesc),
            imageUrl: 3000,
            iconUrl: 3000,
          },
          tagUpdatedAt: {
            'tag-phone-ang': 1000,
            'tag-phone-css': 3500,
            'tag-removed-on-a': 2000,
            'tag-a-only': 2500,
          },
        }),
        makeBookmark({
          id: 'bm-same-desc-tie',
          url: 'https://playwright.dev/',
          title: 'Playwright',
          description: 'Same text',
          tagIds: ['tag-shared'],
          createdAt: 1000,
          updatedAt: 2500,
          fieldUpdatedAt: {
            url: 1000,
            title: 1000,
            description: 2500,
            descriptionPrevHash: hashText('prev-b'),
          },
        }),
      ],
      tags: [
        makeTag({
          id: 'tag-phone-ang',
          label: 'angular',
          description: 'Phone tag desc',
          createdAt: 1500,
          updatedAt: 2400,
          descriptionUpdatedAt: 2400,
        }),
        makeTag({
          id: 'tag-phone-css',
          label: 'css',
          createdAt: 2000,
          updatedAt: 2000,
        }),
        makeTag({
          id: 'tag-shared',
          label: 'shared',
          description: 'Same tag note',
          createdAt: 1000,
          updatedAt: 2200,
          descriptionUpdatedAt: 2200,
          descriptionPrevHash: hashText('tag-prev-b'),
        }),
      ],
      usageEvents: [
        { id: 'ev-p1', bookmarkId: 'bm-phone-dup', deviceId: 'dev-phone', usedAt: 2600 },
      ],
      personalDeviceIds: ['dev-phone'],
    };

    const snapA = extractSyncSnapshot(stateA, scope, 'dev-laptop');
    const snapB = extractSyncSnapshot(stateB, scope, 'dev-phone');

    const mergedA = mergeSyncSnapshot(stateA, snapB, scope);
    const mergedB = mergeSyncSnapshot(stateB, snapA, scope);

    const hashA = computeScopeStateHash(mergedA, scope);
    const hashB = computeScopeStateHash(mergedB, scope);
    expect(hashA).toBe(hashB);

    // Re-merging converged states in either direction is a no-op with the exact same hash
    const reMergedA = mergeSyncSnapshot(
      mergedA,
      extractSyncSnapshot(mergedB, scope, 'dev-phone'),
      scope,
    );
    expect(computeScopeStateHash(reMergedA, scope)).toBe(hashA);
    expect(reMergedA.changedBookmarks).toHaveLength(0);
    expect(reMergedA.changedTags).toHaveLength(0);
  });
});
