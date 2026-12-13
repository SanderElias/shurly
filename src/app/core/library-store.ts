import { Service, computed, inject, signal } from '@angular/core';
import { IndexedDb } from './indexed-db';
import {
  Bookmark,
  BookmarkDraft,
  TagSummary,
  deriveTitleFromUrl,
  normalizeTags,
  normalizeUrl,
} from './models/bookmark.model';
import {
  Collection,
  CollectionDraft,
  bookmarkMatchesCollection,
} from './models/collection.model';
import { LibraryBackup } from './models/library-backup.model';
import { SyncMergeSummary, SyncScope, SyncSnapshot } from './models/sync.model';
import {
  extractSyncSnapshot,
  mergeSyncSnapshot,
  mergeUsageCounters,
} from './sync/sync-engine';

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
  private readonly _rawCollections = signal<Collection[]>([]);
  private readonly _deviceId = signal<string>('');
  private readonly _ready = signal<boolean>(false);

  readonly deviceId = this._deviceId.asReadonly();
  readonly ready = this._ready.asReadonly();

  readonly bookmarks = computed(() =>
    this._rawBookmarks()
      .filter((b) => b.deletedAt === null)
      .sort((a, b) => b.createdAt - a.createdAt),
  );

  readonly collections = computed(() =>
    this._rawCollections()
      .filter((c) => c.deletedAt === null)
      .sort((a, b) => a.name.localeCompare(b.name)),
  );

  readonly allTags = computed<TagSummary[]>(() => {
    const counts = new Map<string, number>();

    for (const bookmark of this.bookmarks()) {
      for (const tag of bookmark.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }

    for (const collection of this.collections()) {
      for (const tag of collection.tags) {
        if (!counts.has(tag)) {
          counts.set(tag, 0);
        }
      }
    }

    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  });

  readonly collectionBookmarkCounts = computed(() => {
    const counts = new Map<string, number>();
    const activeBookmarks = this.bookmarks();
    for (const collection of this.collections()) {
      let count = 0;
      for (const bookmark of activeBookmarks) {
        if (bookmarkMatchesCollection(bookmark, collection)) {
          count++;
        }
      }
      counts.set(collection.id, count);
    }
    return counts;
  });

  readonly whenReady: Promise<void>;

  constructor() {
    this.whenReady = this.hydrate();
  }

  getBookmarkById(id: string): Bookmark | undefined {
    return this.bookmarks().find((b) => b.id === id);
  }

  getCollectionById(id: string): Collection | undefined {
    return this.collections().find((c) => c.id === id);
  }

  isCollectionOwner(collection: Collection): boolean {
    const currentDevice = this._deviceId();
    return currentDevice.length > 0 && collection.ownerId === currentDevice;
  }

  async addBookmark(draft: BookmarkDraft): Promise<Bookmark> {
    await this.whenReady;
    const normalizedUrl = normalizeUrl(draft.url);
    if (!normalizedUrl) {
      throw new Error('Please enter a valid http(s) URL.');
    }

    const now = Date.now();
    const bookmark: Bookmark = {
      id: createId(),
      url: normalizedUrl,
      title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
      description: draft.description.trim(),
      tags: normalizeTags(draft.tags),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      usage: {},
    };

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

    const updated: Bookmark = {
      ...existing,
      url: normalizedUrl,
      title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
      description: draft.description.trim(),
      tags: normalizeTags(draft.tags),
      updatedAt: Date.now(),
    };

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

  async addCollection(draft: CollectionDraft): Promise<Collection> {
    await this.whenReady;
    const name = draft.name.trim();
    if (!name) {
      throw new Error('Collection name is required.');
    }

    const tags = normalizeTags(draft.tags);
    if (tags.length === 0) {
      throw new Error('Add at least one tag to define this collection.');
    }

    const now = Date.now();
    const collection: Collection = {
      id: createId(),
      name,
      description: draft.description.trim(),
      tags,
      shareMode: draft.shareMode,
      ownerId: this._deviceId(),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };

    this._rawCollections.update((list) => [...list, collection]);
    await this.db.putCollection(collection);
    return collection;
  }

  async updateCollection(id: string, draft: CollectionDraft): Promise<Collection | null> {
    await this.whenReady;
    const existing = this._rawCollections().find((c) => c.id === id && c.deletedAt === null);
    if (!existing) {
      return null;
    }

    const name = draft.name.trim();
    if (!name) {
      throw new Error('Collection name is required.');
    }

    const isOwner = this.isCollectionOwner(existing);
    const nextTags = isOwner ? normalizeTags(draft.tags) : existing.tags;
    if (nextTags.length === 0) {
      throw new Error('Add at least one tag to define this collection.');
    }

    const updated: Collection = {
      ...existing,
      name,
      description: draft.description.trim(),
      tags: nextTags,
      shareMode: isOwner ? draft.shareMode : existing.shareMode,
      updatedAt: Date.now(),
    };

    this._rawCollections.update((list) => list.map((c) => (c.id === id ? updated : c)));
    await this.db.putCollection(updated);
    return updated;
  }

  async deleteCollection(id: string): Promise<void> {
    await this.whenReady;
    const existing = this._rawCollections().find((c) => c.id === id && c.deletedAt === null);
    if (!existing) {
      return;
    }

    const now = Date.now();
    const tombstoned: Collection = {
      ...existing,
      deletedAt: now,
      updatedAt: now,
    };

    this._rawCollections.update((list) => list.map((c) => (c.id === id ? tombstoned : c)));
    await this.db.putCollection(tombstoned);
  }

  async importBookmarkDrafts(
    drafts: readonly BookmarkDraft[],
  ): Promise<{ added: number; skipped: number }> {
    await this.whenReady;
    const existingUrls = new Set(this.bookmarks().map((b) => b.url));
    const toInsert: Bookmark[] = [];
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
      toInsert.push({
        id: createId(),
        url: normalizedUrl,
        title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
        description: draft.description.trim(),
        tags: normalizeTags(draft.tags),
        createdAt: stamp,
        updatedAt: stamp,
        deletedAt: null,
        usage: {},
      });
    }

    if (toInsert.length > 0) {
      this._rawBookmarks.update((list) => [...toInsert, ...list]);
      await this.db.putBookmarks(toInsert);
    }

    return { added: toInsert.length, skipped };
  }

  exportBackup(): LibraryBackup {
    return {
      version: 1,
      exportedAt: Date.now(),
      deviceId: this._deviceId(),
      bookmarks: this._rawBookmarks(),
      collections: this._rawCollections(),
    };
  }

  async importBackup(
    backup: LibraryBackup,
  ): Promise<{ bookmarksMerged: number; collectionsMerged: number }> {
    await this.whenReady;
    if (backup.version !== 1) {
      throw new Error('Unsupported backup format version.');
    }

    const bookmarkMap = new Map(this._rawBookmarks().map((b) => [b.id, b]));
    const changedBookmarks: Bookmark[] = [];

    for (const incoming of backup.bookmarks ?? []) {
      const normalizedUrl = normalizeUrl(incoming.url);
      if (!incoming.id || !normalizedUrl) {
        continue;
      }
      const cleanIncoming: Bookmark = {
        ...incoming,
        url: normalizedUrl,
        title: incoming.title?.trim() || deriveTitleFromUrl(normalizedUrl),
        description: incoming.description?.trim() ?? '',
        tags: normalizeTags(incoming.tags ?? []),
        deletedAt: incoming.deletedAt ?? null,
        usage: incoming.usage ?? {},
      };

      const local = bookmarkMap.get(cleanIncoming.id);
      if (!local) {
        bookmarkMap.set(cleanIncoming.id, cleanIncoming);
        changedBookmarks.push(cleanIncoming);
      } else {
        const winner = cleanIncoming.updatedAt >= local.updatedAt ? cleanIncoming : local;
        const merged: Bookmark = {
          ...winner,
          usage: mergeUsageCounters(local.usage, cleanIncoming.usage),
        };
        bookmarkMap.set(merged.id, merged);
        changedBookmarks.push(merged);
      }
    }

    const collectionMap = new Map(this._rawCollections().map((c) => [c.id, c]));
    const changedCollections: Collection[] = [];

    for (const incoming of backup.collections ?? []) {
      if (!incoming.id || !incoming.name?.trim()) {
        continue;
      }
      const cleanIncoming: Collection = {
        ...incoming,
        name: incoming.name.trim(),
        description: incoming.description?.trim() ?? '',
        tags: normalizeTags(incoming.tags ?? []),
        shareMode: incoming.shareMode === 'collaborative' ? 'collaborative' : 'readonly',
        ownerId: incoming.ownerId || this._deviceId(),
        deletedAt: incoming.deletedAt ?? null,
      };

      const local = collectionMap.get(cleanIncoming.id);
      if (!local || cleanIncoming.updatedAt >= local.updatedAt) {
        collectionMap.set(cleanIncoming.id, cleanIncoming);
        changedCollections.push(cleanIncoming);
      }
    }

    if (changedBookmarks.length > 0) {
      this._rawBookmarks.set(Array.from(bookmarkMap.values()));
      await this.db.putBookmarks(changedBookmarks);
    }

    if (changedCollections.length > 0) {
      this._rawCollections.set(Array.from(collectionMap.values()));
      await this.db.putCollections(changedCollections);
    }

    return {
      bookmarksMerged: changedBookmarks.length,
      collectionsMerged: changedCollections.length,
    };
  }

  async buildSyncSnapshot(scope: SyncScope): Promise<SyncSnapshot> {
    await this.whenReady;
    return extractSyncSnapshot(
      {
        bookmarks: this._rawBookmarks(),
        collections: this._rawCollections(),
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
        collections: this._rawCollections(),
      },
      incoming,
      scope,
      this._deviceId(),
    );

    if (result.changedBookmarks.length > 0) {
      this._rawBookmarks.set(result.bookmarks);
      await this.db.putBookmarks(result.changedBookmarks);
    }

    if (result.changedCollections.length > 0) {
      this._rawCollections.set(result.collections);
      await this.db.putCollections(result.changedCollections);
    }

    return result.summary;
  }

  private async hydrate(): Promise<void> {
    let deviceId = await this.db.getMeta<string>(DEVICE_ID_META_KEY);
    if (!deviceId) {
      deviceId = createId();
      await this.db.setMeta(DEVICE_ID_META_KEY, deviceId);
    }
    this._deviceId.set(deviceId);

    const [bookmarks, collections] = await Promise.all([
      this.db.getAllBookmarks(),
      this.db.getAllCollections(),
    ]);

    this._rawBookmarks.set(bookmarks);
    this._rawCollections.set(collections);
    this._ready.set(true);
  }
}
