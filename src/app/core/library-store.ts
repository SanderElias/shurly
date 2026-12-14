import { Service, computed, inject, signal } from '@angular/core';
import { IndexedDb } from './indexed-db';
import {
  Bookmark,
  BookmarkDraft,
  deriveTitleFromUrl,
  normalizeUrl,
} from './models/bookmark.model';
import { AnyLibraryBackup, LibraryBackup } from './models/library-backup.model';
import {
  SyncMergeSummary,
  SyncReviewDiff,
  SyncScope,
  SyncSnapshot,
} from './models/sync.model';
import {
  Tag,
  TagDraft,
  TagWithCount,
  normalizeTagLabel,
  normalizeTagLookupKey,
} from './models/tag.model';
import {
  computeScopeStateHash,
  computeSyncReviewDiff,
  extractSyncSnapshot,
  mergeBookmarkTagsAddOnly,
  mergeSyncSnapshot,
  mergeUsageCounters,
} from './sync/sync-engine';
import { LegacyV1Bookmark, migrateV1Data } from './v1-migration';

const DEVICE_ID_META_KEY = 'deviceId';

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `shurly-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

@Service()
export class LibraryStore {
  private readonly db = inject(IndexedDb);

  private readonly _rawBookmarks = signal<Bookmark[]>([]);
  private readonly _rawTags = signal<Tag[]>([]);
  private readonly _deviceId = signal<string>('');
  private readonly _ready = signal<boolean>(false);

  readonly deviceId = this._deviceId.asReadonly();
  readonly ready = this._ready.asReadonly();

  readonly bookmarks = computed(() =>
    this._rawBookmarks()
      .filter((b) => b.deletedAt === null)
      .sort((a, b) => b.createdAt - a.createdAt),
  );

  readonly tags = computed(() =>
    this._rawTags()
      .filter((t) => t.deletedAt === null)
      .sort((a, b) => a.label.localeCompare(b.label)),
  );

  readonly tagMap = computed(() => new Map(this.tags().map((t) => [t.id, t])));

  readonly collections = computed(() => this.tags().filter((t) => t.isCollection));

  readonly regularTags = computed(() => this.tags().filter((t) => !t.isCollection));

  readonly tagBookmarkCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const tag of this.tags()) {
      counts.set(tag.id, 0);
    }
    for (const bookmark of this.bookmarks()) {
      for (const tagId of bookmark.tagIds) {
        counts.set(tagId, (counts.get(tagId) ?? 0) + 1);
      }
    }
    return counts;
  });

  readonly regularTagsWithCounts = computed<TagWithCount[]>(() => {
    const counts = this.tagBookmarkCounts();
    return this.regularTags()
      .map((tag) => ({ tag, count: counts.get(tag.id) ?? 0 }))
      .sort((a, b) => b.count - a.count || a.tag.label.localeCompare(b.tag.label));
  });

  readonly whenReady: Promise<void>;

  constructor() {
    this.whenReady = this.hydrate();
  }

  getBookmarkById(id: string): Bookmark | undefined {
    return this.bookmarks().find((b) => b.id === id);
  }

  getTagById(id: string): Tag | undefined {
    return this.tagMap().get(id);
  }

  resolveBookmarkTags(bookmark: Bookmark): Tag[] {
    const map = this.tagMap();
    const resolved: Tag[] = [];
    for (const id of bookmark.tagIds) {
      const tag = map.get(id);
      if (tag) {
        resolved.push(tag);
      }
    }
    return resolved;
  }

  async addBookmark(draft: BookmarkDraft): Promise<Bookmark> {
    await this.whenReady;
    const normalizedUrl = normalizeUrl(draft.url);
    if (!normalizedUrl) {
      throw new Error('Please enter a valid http(s) URL.');
    }

    const { tagIds, createdTags } = this.resolveDraftTagIds(
      draft.tags,
      draft.collectionIds,
      draft.collections,
    );
    const now = Date.now();
    const bookmark: Bookmark = {
      id: createId(),
      url: normalizedUrl,
      title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
      description: draft.description.trim(),
      tagIds,
      removedTagIds: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      usage: {},
      createdBy: this._deviceId(),
    };

    if (createdTags.length > 0) {
      this._rawTags.update((list) => [...list, ...createdTags]);
      await this.db.putTags(createdTags);
    }

    this._rawBookmarks.update((list) => [bookmark, ...list]);
    await this.db.putBookmark(bookmark);
    return bookmark;
  }

  async updateBookmark(id: string, draft: BookmarkDraft): Promise<Bookmark | null> {
    await this.whenReady;
    const existing = this._rawBookmarks().find((b) => b.id === id && b.deletedAt === null);
    if (!existing) {
      return null;
    }

    const normalizedUrl = normalizeUrl(draft.url);
    if (!normalizedUrl) {
      throw new Error('Please enter a valid http(s) URL.');
    }

    const { tagIds: nextTagIds, createdTags } = this.resolveDraftTagIds(
      draft.tags,
      draft.collectionIds,
      draft.collections,
    );
    const nextTagSet = new Set(nextTagIds);

    // Record tags removed locally so peer sync never re-adds them; clear any tag re-added locally.
    const nextRemovedSet = new Set(existing.removedTagIds.filter((tid) => !nextTagSet.has(tid)));
    for (const prevTagId of existing.tagIds) {
      if (!nextTagSet.has(prevTagId)) {
        nextRemovedSet.add(prevTagId);
      }
    }

    const updated: Bookmark = {
      ...existing,
      url: normalizedUrl,
      title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
      description: draft.description.trim(),
      tagIds: nextTagIds,
      removedTagIds: Array.from(nextRemovedSet),
      updatedAt: Date.now(),
    };

    if (createdTags.length > 0) {
      this._rawTags.update((list) => [...list, ...createdTags]);
      await this.db.putTags(createdTags);
    }

    this._rawBookmarks.update((list) => list.map((b) => (b.id === id ? updated : b)));
    await this.db.putBookmark(updated);
    return updated;
  }

  async deleteBookmark(id: string): Promise<void> {
    await this.whenReady;
    const existing = this._rawBookmarks().find((b) => b.id === id && b.deletedAt === null);
    if (!existing) {
      return;
    }

    const now = Date.now();
    const tombstoned: Bookmark = {
      ...existing,
      deletedAt: now,
      updatedAt: now,
    };

    this._rawBookmarks.update((list) => list.map((b) => (b.id === id ? tombstoned : b)));
    await this.db.putBookmark(tombstoned);
  }

  async recordUsage(id: string): Promise<void> {
    await this.whenReady;
    const existing = this._rawBookmarks().find((b) => b.id === id && b.deletedAt === null);
    if (!existing) {
      return;
    }

    const deviceId = this._deviceId();
    const nextCount = (existing.usage[deviceId] ?? 0) + 1;
    const updated: Bookmark = {
      ...existing,
      usage: {
        ...existing.usage,
        [deviceId]: nextCount,
      },
      updatedAt: Date.now(),
    };

    this._rawBookmarks.update((list) => list.map((b) => (b.id === id ? updated : b)));
    await this.db.putBookmark(updated);
  }

  async addTag(draft: TagDraft): Promise<Tag> {
    await this.whenReady;
    const label = normalizeTagLabel(draft.label);
    if (!label) {
      throw new Error('Label is required.');
    }

    const now = Date.now();
    const tag: Tag = {
      id: createId(),
      label,
      description: draft.description.trim(),
      isCollection: draft.isCollection,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    this._rawTags.update((list) => [...list, tag]);
    await this.db.putTag(tag);
    return tag;
  }

  async updateTag(id: string, draft: TagDraft): Promise<Tag | null> {
    await this.whenReady;
    const existing = this._rawTags().find((t) => t.id === id && t.deletedAt === null);
    if (!existing) {
      return null;
    }

    const label = normalizeTagLabel(draft.label);
    if (!label) {
      throw new Error('Label is required.');
    }

    const updated: Tag = {
      ...existing,
      label,
      description: draft.description.trim(),
      isCollection: draft.isCollection,
      updatedAt: Date.now(),
    };

    this._rawTags.update((list) => list.map((t) => (t.id === id ? updated : t)));
    await this.db.putTag(updated);
    return updated;
  }

  async deleteTag(id: string): Promise<void> {
    await this.whenReady;
    const existing = this._rawTags().find((t) => t.id === id && t.deletedAt === null);
    if (!existing) {
      return;
    }

    const now = Date.now();
    const tombstoned: Tag = {
      ...existing,
      deletedAt: now,
      updatedAt: now,
    };

    this._rawTags.update((list) => list.map((t) => (t.id === id ? tombstoned : t)));
    await this.db.putTag(tombstoned);
  }

  async importBookmarkDrafts(
    drafts: readonly BookmarkDraft[],
  ): Promise<{ added: number; skipped: number }> {
    await this.whenReady;
    const existingUrls = new Set(this.bookmarks().map((b) => b.url));
    const toInsert: Bookmark[] = [];
    const createdTags: Tag[] = [];
    const labelIndex = new Map<string, Tag>();
    for (const tag of this.tags()) {
      const key = normalizeTagLookupKey(tag.label);
      if (!labelIndex.has(key)) {
        labelIndex.set(key, tag);
      }
    }

    let skipped = 0;
    const baseTime = Date.now();

    for (let i = 0; i < drafts.length; i++) {
      const draft = drafts[i];
      const normalizedUrl = normalizeUrl(draft.url);
      if (!normalizedUrl || existingUrls.has(normalizedUrl)) {
        skipped++;
        continue;
      }
      existingUrls.add(normalizedUrl);
      const stamp = baseTime + i;

      const tagIds: string[] = [];
      const seenIds = new Set<string>();
      for (const rawLabel of draft.tags) {
        const label = normalizeTagLabel(rawLabel);
        if (!label) continue;
        const key = label.toLowerCase();
        let tag = labelIndex.get(key);
        if (!tag) {
          tag = {
            id: createId(),
            label,
            description: '',
            isCollection: false,
            createdAt: stamp,
            updatedAt: stamp,
            deletedAt: null,
          };
          labelIndex.set(key, tag);
          createdTags.push(tag);
        }
        if (!seenIds.has(tag.id)) {
          seenIds.add(tag.id);
          tagIds.push(tag.id);
        }
      }

      toInsert.push({
        id: createId(),
        url: normalizedUrl,
        title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
        description: draft.description.trim(),
        tagIds,
        removedTagIds: [],
        createdAt: stamp,
        updatedAt: stamp,
        deletedAt: null,
        usage: {},
        createdBy: this._deviceId(),
      });
    }

    if (createdTags.length > 0) {
      this._rawTags.update((list) => [...list, ...createdTags]);
      await this.db.putTags(createdTags);
    }

    if (toInsert.length > 0) {
      this._rawBookmarks.update((list) => [...toInsert, ...list]);
      await this.db.putBookmarks(toInsert);
    }

    return { added: toInsert.length, skipped };
  }

  exportBackup(): LibraryBackup {
    return {
      version: 2,
      exportedAt: Date.now(),
      deviceId: this._deviceId(),
      bookmarks: this._rawBookmarks(),
      tags: this._rawTags(),
    };
  }

  async importBackup(
    backup: AnyLibraryBackup,
  ): Promise<{ bookmarksMerged: number; tagsMerged: number }> {
    await this.whenReady;

    let incomingBookmarks: readonly Bookmark[];
    let incomingTags: readonly Tag[];

    if (backup.version === 1) {
      const migrated = migrateV1Data(
        backup.bookmarks ?? [],
        backup.collections ?? [],
        this._rawTags(),
      );
      incomingBookmarks = migrated.bookmarks;
      incomingTags = migrated.tags;
    } else if (backup.version === 2) {
      incomingBookmarks = backup.bookmarks ?? [];
      incomingTags = backup.tags ?? [];
    } else {
      throw new Error('Unsupported backup format version.');
    }

    const result = mergeSyncSnapshot(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
      },
      {
        version: 2,
        scope: { kind: 'personal' },
        senderDeviceId: backup.deviceId || 'backup',
        sentAt: backup.exportedAt || Date.now(),
        bookmarks: incomingBookmarks,
        tags: incomingTags,
      },
      { kind: 'personal' },
    );

    if (result.changedTags.length > 0) {
      this._rawTags.set(result.tags);
      await this.db.putTags(result.changedTags);
    }

    if (result.changedBookmarks.length > 0) {
      this._rawBookmarks.set(result.bookmarks);
      await this.db.putBookmarks(result.changedBookmarks);
    }

    return {
      bookmarksMerged: result.changedBookmarks.length,
      tagsMerged: result.changedTags.length,
    };
  }

  async buildSyncSnapshot(scope: SyncScope): Promise<SyncSnapshot> {
    await this.whenReady;
    return extractSyncSnapshot(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
      },
      scope,
      this._deviceId(),
    );
  }

  async applySyncSnapshot(incoming: SyncSnapshot, scope: SyncScope): Promise<SyncMergeSummary> {
    await this.whenReady;
    const result = mergeSyncSnapshot(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
      },
      incoming,
      scope,
    );

    if (result.changedTags.length > 0) {
      this._rawTags.set(result.tags);
      await this.db.putTags(result.changedTags);
    }

    if (result.changedBookmarks.length > 0) {
      this._rawBookmarks.set(result.bookmarks);
      await this.db.putBookmarks(result.changedBookmarks);
    }

    return result.summary;
  }

  async computeStateHash(scope: SyncScope): Promise<string> {
    await this.whenReady;
    return computeScopeStateHash(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
      },
      scope,
    );
  }

  async computeCollectionReviewDiff(
    incoming: SyncSnapshot,
    scope: Extract<SyncScope, { kind: 'collection' }>,
  ): Promise<SyncReviewDiff> {
    await this.whenReady;
    return computeSyncReviewDiff(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
      },
      incoming,
      scope,
    );
  }

  async applyApprovedCollectionChanges(
    collectionTag: Tag | null,
    incomingTags: readonly Tag[],
    approvedBookmarks: readonly Bookmark[],
  ): Promise<{
    bookmarksAdded: number;
    bookmarksUpdated: number;
    bookmarksDeleted: number;
    tagsAdded: number;
  }> {
    await this.whenReady;

    // Determine which tag IDs are actually needed by the collection or approved bookmarks.
    const neededTagIds = new Set<string>();
    if (collectionTag) {
      neededTagIds.add(collectionTag.id);
    }
    for (const bm of approvedBookmarks) {
      for (const tid of bm.tagIds) {
        neededTagIds.add(tid);
      }
    }

    // Add-only Tag save: add unknown tags locally, NEVER overwrite existing personal labels.
    const tagMap = new Map(this._rawTags().map((t) => [t.id, t]));
    const incomingTagMap = new Map(incomingTags.map((t) => [t.id, t]));
    if (collectionTag) {
      incomingTagMap.set(collectionTag.id, { ...collectionTag, isCollection: true, deletedAt: null });
    }

    const tagsToPersist: Tag[] = [];
    for (const tid of neededTagIds) {
      if (tagMap.has(tid)) {
        continue;
      }
      const candidate = incomingTagMap.get(tid);
      if (candidate) {
        const cleanTag: Tag = {
          ...candidate,
          isCollection: collectionTag ? candidate.id === collectionTag.id : false,
          deletedAt: null,
        };
        tagMap.set(cleanTag.id, cleanTag);
        tagsToPersist.push(cleanTag);
      }
    }

    if (tagsToPersist.length > 0) {
      this._rawTags.set(Array.from(tagMap.values()));
      await this.db.putTags(tagsToPersist);
    }

    let bookmarksAdded = 0;
    let bookmarksUpdated = 0;
    let bookmarksDeleted = 0;

    if (approvedBookmarks.length > 0) {
      const bmMap = new Map(this._rawBookmarks().map((b) => [b.id, b]));
      const toPersist: Bookmark[] = [];

      for (const item of approvedBookmarks) {
        const existing = bmMap.get(item.id);
        if (!existing) {
          const fresh: Bookmark = {
            ...item,
            removedTagIds: [],
          };
          bmMap.set(fresh.id, fresh);
          toPersist.push(fresh);
          if (fresh.deletedAt === null) {
            bookmarksAdded++;
          }
        } else {
          const merged: Bookmark = {
            ...item,
            tagIds: mergeBookmarkTagsAddOnly(existing, item.tagIds),
            removedTagIds: existing.removedTagIds,
            usage: mergeUsageCounters(existing.usage, item.usage),
          };
          bmMap.set(merged.id, merged);
          toPersist.push(merged);
          if (existing.deletedAt === null && merged.deletedAt !== null) {
            bookmarksDeleted++;
          } else {
            bookmarksUpdated++;
          }
        }
      }

      if (toPersist.length > 0) {
        this._rawBookmarks.set(Array.from(bmMap.values()));
        await this.db.putBookmarks(toPersist);
      }
    }

    return {
      bookmarksAdded,
      bookmarksUpdated,
      bookmarksDeleted,
      tagsAdded: tagsToPersist.length,
    };
  }

  private resolveDraftTagIds(
    rawLabels: readonly string[],
    explicitCollectionIds: readonly string[] = [],
    rawCollectionLabels: readonly string[] = [],
  ): { tagIds: string[]; createdTags: Tag[] } {
    const activeTags = this.tags();
    const regularLabelMap = new Map<string, Tag>();
    const collectionLabelMap = new Map<string, Tag>();
    for (const tag of activeTags) {
      const key = normalizeTagLookupKey(tag.label);
      if (tag.isCollection) {
        if (!collectionLabelMap.has(key)) {
          collectionLabelMap.set(key, tag);
        }
      } else if (!regularLabelMap.has(key)) {
        regularLabelMap.set(key, tag);
      }
    }

    const activeIdSet = new Set(activeTags.map((t) => t.id));
    const chosenIds = new Set<string>();
    const createdTags: Tag[] = [];
    const now = Date.now();

    for (const colId of explicitCollectionIds) {
      if (activeIdSet.has(colId)) {
        chosenIds.add(colId);
      }
    }

    for (const raw of rawCollectionLabels) {
      const label = normalizeTagLabel(raw);
      if (!label) continue;
      const key = label.toLowerCase();
      let col = collectionLabelMap.get(key);
      if (!col) {
        col = {
          id: createId(),
          label,
          description: '',
          isCollection: true,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        collectionLabelMap.set(key, col);
        createdTags.push(col);
      }
      chosenIds.add(col.id);
    }

    for (const raw of rawLabels) {
      const label = normalizeTagLabel(raw);
      if (!label) continue;
      const key = label.toLowerCase();
      let tag = regularLabelMap.get(key) ?? collectionLabelMap.get(key);
      if (!tag) {
        tag = {
          id: createId(),
          label,
          description: '',
          isCollection: false,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        };
        regularLabelMap.set(key, tag);
        createdTags.push(tag);
      }
      chosenIds.add(tag.id);
    }

    return { tagIds: Array.from(chosenIds), createdTags };
  }

  private async hydrate(): Promise<void> {
    let deviceId = await this.db.getMeta<string>(DEVICE_ID_META_KEY);
    if (!deviceId) {
      deviceId = createId();
      await this.db.setMeta(DEVICE_ID_META_KEY, deviceId);
    }
    this._deviceId.set(deviceId);

    const [bookmarks, tags] = await Promise.all([
      this.db.getAllBookmarks(),
      this.db.getAllTags(),
    ]);

    const hasLegacyBookmarks = bookmarks.some((b) =>
      Array.isArray((b as unknown as LegacyV1Bookmark).tags),
    );
    if (hasLegacyBookmarks) {
      const migrated = migrateV1Data(bookmarks, [], tags);
      this._rawBookmarks.set(migrated.bookmarks);
      this._rawTags.set(migrated.tags);
      await Promise.all([
        this.db.putTags(migrated.tags),
        this.db.putBookmarks(migrated.bookmarks),
      ]);
    } else {
      this._rawBookmarks.set(
        bookmarks.map((b) => ({
          ...b,
          tagIds: Array.isArray(b.tagIds) ? b.tagIds : [],
          removedTagIds: Array.isArray(b.removedTagIds) ? b.removedTagIds : [],
        })),
      );
      this._rawTags.set(tags);
    }
    this._ready.set(true);
  }
}
