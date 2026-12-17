import { OnDestroy, Service, computed, inject, signal } from '@angular/core';
import { findDuplicateBookmarkGroups, findDuplicateTagGroups } from './duplicate-finder';
import { IndexedDb } from './indexed-db';
import {
  Bookmark,
  BookmarkDraft,
  UsageEvent,
  UsageSummary,
  deriveTitleFromUrl,
  getUsageSummary,
  hashText,
  normalizeUrl,
} from './models/bookmark.model';
import { AnyLibraryBackup, LibraryBackup } from './models/library-backup.model';
import { SyncMergeSummary, SyncReviewDiff, SyncScope, SyncSnapshot } from './models/sync.model';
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
const PERSONAL_DEVICES_META_KEY = 'personalDeviceIds';
const LIBRARY_BROADCAST_CHANNEL = 'shurly-library-db';

function createId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `shurly-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

@Service()
export class LibraryStore implements OnDestroy {
  private readonly db = inject(IndexedDb);
  private readonly tabId = createId();
  private readonly broadcastChannel: BroadcastChannel | null =
    typeof globalThis.BroadcastChannel === 'function'
      ? new BroadcastChannel(LIBRARY_BROADCAST_CHANNEL)
      : null;

  private readonly _rawBookmarks = signal<Bookmark[]>([]);
  private readonly _rawTags = signal<Tag[]>([]);
  private readonly _usageEvents = signal<UsageEvent[]>([]);
  private readonly _deviceId = signal<string>('');
  private readonly _personalDeviceIds = signal<string[]>([]);
  private readonly _ready = signal<boolean>(false);
  private readonly _localMutationVersion = signal<number>(0);

  readonly deviceId = this._deviceId.asReadonly();
  readonly personalDeviceIds = this._personalDeviceIds.asReadonly();
  readonly usageEvents = this._usageEvents.asReadonly();
  readonly ready = this._ready.asReadonly();
  readonly localMutationVersion = this._localMutationVersion.asReadonly();

  readonly personalDeviceIdSet = computed<ReadonlySet<string>>(() => {
    const ids = new Set(this._personalDeviceIds());
    const current = this._deviceId();
    if (current) {
      ids.add(current);
    }
    return ids;
  });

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

  /** Per-bookmark map of deviceId -> event count from the private usage_events log. */
  private readonly eventCountsByBookmark = computed(() => {
    const byBookmark = new Map<string, Map<string, number>>();
    for (const ev of this._usageEvents()) {
      let devMap = byBookmark.get(ev.bookmarkId);
      if (!devMap) {
        devMap = new Map<string, number>();
        byBookmark.set(ev.bookmarkId, devMap);
      }
      devMap.set(ev.deviceId, (devMap.get(ev.deviceId) ?? 0) + 1);
    }
    return byBookmark;
  });

  readonly usageSummaryMap = computed(() => {
    const personal = this.personalDeviceIdSet();
    const eventsByBm = this.eventCountsByBookmark();
    const summaries = new Map<string, UsageSummary>();
    for (const bm of this.bookmarks()) {
      summaries.set(bm.id, getUsageSummary(bm, personal, eventsByBm.get(bm.id)));
    }
    return summaries;
  });

  readonly duplicateTagGroups = computed(() => findDuplicateTagGroups(this.tags()));

  readonly duplicateBookmarkGroups = computed(() => findDuplicateBookmarkGroups(this.bookmarks()));

  readonly totalDuplicateGroupCount = computed(
    () => this.duplicateTagGroups().length + this.duplicateBookmarkGroups().length,
  );

  readonly whenReady: Promise<void>;

  constructor() {
    this.whenReady = this.hydrate();
    if (this.broadcastChannel) {
      this.broadcastChannel.onmessage = (event: MessageEvent) => {
        const data = event.data as {
          type?: string;
          tabId?: string;
          localMutation?: boolean;
        } | null;
        if (!data || data.tabId === this.tabId) {
          return;
        }
        if (data.type === 'db-updated') {
          void this.reloadFromDb(Boolean(data.localMutation));
        }
      };
    }
  }

  ngOnDestroy(): void {
    this.broadcastChannel?.close();
  }

  async reloadFromDb(notifyLocalMutation = false): Promise<void> {
    await this.whenReady;
    const [bookmarks, tags, usageEvents, savedPersonalIds] = await Promise.all([
      this.db.getAllBookmarks(),
      this.db.getAllTags(),
      this.db.getAllUsageEvents(),
      this.db.getMeta<string[]>(PERSONAL_DEVICES_META_KEY),
    ]);

    const currentDeviceId = this._deviceId();
    const personalIds = Array.from(
      new Set([
        ...(currentDeviceId ? [currentDeviceId] : []),
        ...(Array.isArray(savedPersonalIds) ? savedPersonalIds : []),
      ]),
    );

    this._usageEvents.set(usageEvents);
    this._personalDeviceIds.set(personalIds);
    this._rawBookmarks.set(
      bookmarks.map((b) => ({
        ...b,
        tagIds: Array.isArray(b.tagIds) ? b.tagIds : [],
        removedTagIds: Array.isArray(b.removedTagIds) ? b.removedTagIds : [],
      })),
    );
    this._rawTags.set(tags);

    if (notifyLocalMutation) {
      this._localMutationVersion.update((v) => v + 1);
    }
  }

  private markLocalMutation(): void {
    this._localMutationVersion.update((v) => v + 1);
    this.broadcastDbUpdated(true);
  }

  private broadcastDbUpdated(localMutation: boolean): void {
    try {
      this.broadcastChannel?.postMessage({
        type: 'db-updated',
        tabId: this.tabId,
        localMutation,
      });
    } catch {
      // Ignore closed channel errors during teardown.
    }
  }

  getBookmarkById(id: string): Bookmark | undefined {
    return this.bookmarks().find((b) => b.id === id);
  }

  getTagById(id: string): Tag | undefined {
    return this.tagMap().get(id);
  }

  getUsageSummaryForBookmark(bookmark: Bookmark): UsageSummary {
    return (
      this.usageSummaryMap().get(bookmark.id) ??
      getUsageSummary(
        bookmark,
        this.personalDeviceIdSet(),
        this.eventCountsByBookmark().get(bookmark.id),
      )
    );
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
    const tagUpdatedAt: Record<string, number> = {};
    for (const tid of tagIds) {
      tagUpdatedAt[tid] = now;
    }

    const normalizedImageUrl = draft.imageUrl?.trim() ? normalizeUrl(draft.imageUrl) : null;
    const normalizedIconUrl = draft.iconUrl?.trim() ? normalizeUrl(draft.iconUrl) : null;

    const bookmark: Bookmark = {
      id: createId(),
      url: normalizedUrl,
      title: draft.title.trim() || deriveTitleFromUrl(normalizedUrl),
      description: draft.description.trim(),
      ...(normalizedImageUrl ? { imageUrl: normalizedImageUrl } : {}),
      ...(normalizedIconUrl ? { iconUrl: normalizedIconUrl } : {}),
      tagIds,
      removedTagIds: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      usage: {},
      createdBy: this._deviceId(),
      fieldUpdatedAt: {
        url: now,
        title: now,
        description: now,
        imageUrl: now,
        iconUrl: now,
      },
      ...(tagIds.length > 0 ? { tagUpdatedAt } : {}),
    };

    if (createdTags.length > 0) {
      this._rawTags.update((list) => [...list, ...createdTags]);
      await this.db.putTags(createdTags);
    }

    this._rawBookmarks.update((list) => [bookmark, ...list]);
    await this.db.putBookmark(bookmark);
    this.markLocalMutation();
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
    const prevTagSet = new Set(existing.tagIds);
    const now = Date.now();

    // Record tags removed locally so peer sync never re-adds them; clear any tag re-added locally.
    const nextRemovedSet = new Set(existing.removedTagIds.filter((tid) => !nextTagSet.has(tid)));
    for (const prevTagId of existing.tagIds) {
      if (!nextTagSet.has(prevTagId)) {
        nextRemovedSet.add(prevTagId);
      }
    }

    // Track per-tag mutation timestamps so concurrent personal tag edits merge cleanly
    const nextTagUpdatedAt: Record<string, number> = { ...(existing.tagUpdatedAt ?? {}) };
    for (const tid of nextTagIds) {
      if (!prevTagSet.has(tid)) {
        nextTagUpdatedAt[tid] = now;
      } else if (nextTagUpdatedAt[tid] === undefined) {
        nextTagUpdatedAt[tid] = existing.updatedAt;
      }
    }
    for (const tid of existing.tagIds) {
      if (!nextTagSet.has(tid)) {
        nextTagUpdatedAt[tid] = now;
      }
    }

    const nextTitle = draft.title.trim() || deriveTitleFromUrl(normalizedUrl);
    const nextDesc = draft.description.trim();
    const nextImageUrl =
      draft.imageUrl !== undefined
        ? draft.imageUrl.trim()
          ? (normalizeUrl(draft.imageUrl) ?? undefined)
          : undefined
        : existing.imageUrl;
    const nextIconUrl =
      draft.iconUrl !== undefined
        ? draft.iconUrl.trim()
          ? (normalizeUrl(draft.iconUrl) ?? undefined)
          : undefined
        : existing.iconUrl;
    const prevFields = existing.fieldUpdatedAt;

    const urlChanged = normalizedUrl !== existing.url;
    const titleChanged = nextTitle !== existing.title;
    const descChanged = nextDesc !== existing.description;
    const imageChanged = (nextImageUrl ?? '') !== (existing.imageUrl ?? '');
    const iconChanged = (nextIconUrl ?? '') !== (existing.iconUrl ?? '');

    const { imageUrl: _prevImg, iconUrl: _prevIcon, ...existingBase } = existing;

    const updated: Bookmark = {
      ...existingBase,
      url: normalizedUrl,
      title: nextTitle,
      description: nextDesc,
      ...(nextImageUrl ? { imageUrl: nextImageUrl } : {}),
      ...(nextIconUrl ? { iconUrl: nextIconUrl } : {}),
      tagIds: nextTagIds,
      removedTagIds: Array.from(nextRemovedSet),
      updatedAt: now,
      fieldUpdatedAt: {
        url: urlChanged ? now : (prevFields?.url ?? existing.updatedAt),
        title: titleChanged ? now : (prevFields?.title ?? existing.updatedAt),
        description: descChanged ? now : (prevFields?.description ?? existing.updatedAt),
        ...(descChanged
          ? { descriptionPrevHash: hashText(existing.description) }
          : prevFields?.descriptionPrevHash
            ? { descriptionPrevHash: prevFields.descriptionPrevHash }
            : {}),
        imageUrl: imageChanged ? now : (prevFields?.imageUrl ?? existing.updatedAt),
        iconUrl: iconChanged ? now : (prevFields?.iconUrl ?? existing.updatedAt),
      },
      ...(Object.keys(nextTagUpdatedAt).length > 0 ? { tagUpdatedAt: nextTagUpdatedAt } : {}),
    };

    if (createdTags.length > 0) {
      this._rawTags.update((list) => [...list, ...createdTags]);
      await this.db.putTags(createdTags);
    }

    this._rawBookmarks.update((list) => list.map((b) => (b.id === id ? updated : b)));
    await this.db.putBookmark(updated);
    this.markLocalMutation();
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
    this.markLocalMutation();
  }

  async recordUsage(id: string): Promise<void> {
    await this.whenReady;
    const existing = this._rawBookmarks().find((b) => b.id === id && b.deletedAt === null);
    if (!existing) {
      return;
    }

    const deviceId = this._deviceId();
    const now = Date.now();
    const event: UsageEvent = {
      id: createId(),
      bookmarkId: id,
      deviceId,
      usedAt: now,
    };

    this._usageEvents.update((list) => [...list, event]);
    await this.db.putUsageEvent(event);

    const eventCount = this.eventCountsByBookmark().get(id)?.get(deviceId) ?? 1;
    const nextCount = Math.max((existing.usage[deviceId] ?? 0) + 1, eventCount);
    const updated: Bookmark = {
      ...existing,
      usage: {
        ...existing.usage,
        [deviceId]: nextCount,
      },
    };

    this._rawBookmarks.update((list) => list.map((b) => (b.id === id ? updated : b)));
    await this.db.putBookmark(updated);
    this.markLocalMutation();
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
      descriptionUpdatedAt: now,
    };

    this._rawTags.update((list) => [...list, tag]);
    await this.db.putTag(tag);
    this.markLocalMutation();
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

    const now = Date.now();
    const nextDesc = draft.description.trim();
    const descChanged = nextDesc !== existing.description;

    const updated: Tag = {
      ...existing,
      label,
      description: nextDesc,
      isCollection: draft.isCollection,
      updatedAt: now,
      descriptionUpdatedAt: descChanged
        ? now
        : (existing.descriptionUpdatedAt ?? existing.updatedAt),
      ...(descChanged
        ? { descriptionPrevHash: hashText(existing.description) }
        : existing.descriptionPrevHash
          ? { descriptionPrevHash: existing.descriptionPrevHash }
          : {}),
    };

    this._rawTags.update((list) => list.map((t) => (t.id === id ? updated : t)));
    await this.db.putTag(updated);
    this.markLocalMutation();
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
    this.markLocalMutation();
  }

  /**
   * Merges duplicate tags into a single chosen tag:
   * - Keeps `keepTagId` (preserving its label casing and `isCollection`).
   * - Fills `description` only if the kept tag has none yet.
   * - Rewrites all bookmarks referencing any duplicate tag ID to point to `keepTagId`.
   * - Soft-deletes the duplicate tags.
   */
  async mergeDuplicateTags(
    keepTagId: string,
    duplicateTagIds: readonly string[],
  ): Promise<{ bookmarksUpdated: number; tagsRemoved: number }> {
    await this.whenReady;
    const dupSet = new Set(duplicateTagIds.filter((id) => id !== keepTagId));
    if (dupSet.size === 0) {
      return { bookmarksUpdated: 0, tagsRemoved: 0 };
    }

    const rawTags = this._rawTags();
    const keepTag = rawTags.find((t) => t.id === keepTagId && t.deletedAt === null);
    if (!keepTag) {
      return { bookmarksUpdated: 0, tagsRemoved: 0 };
    }

    const dupTags = rawTags.filter((t) => dupSet.has(t.id) && t.deletedAt === null);
    if (dupTags.length === 0) {
      return { bookmarksUpdated: 0, tagsRemoved: 0 };
    }

    const now = Date.now();
    const fallbackDesc =
      keepTag.description || dupTags.find((t) => t.description.trim())?.description.trim() || '';

    const tagsToPersist: Tag[] = [];
    const nextTags = rawTags.map((tag) => {
      if (tag.id === keepTagId) {
        if (fallbackDesc !== tag.description) {
          const updated: Tag = {
            ...tag,
            description: fallbackDesc,
            updatedAt: now,
            descriptionUpdatedAt: now,
            descriptionPrevHash: hashText(tag.description),
          };
          tagsToPersist.push(updated);
          return updated;
        }
        return tag;
      }
      if (dupSet.has(tag.id) && tag.deletedAt === null) {
        const tombstoned: Tag = {
          ...tag,
          deletedAt: now,
          updatedAt: now,
        };
        tagsToPersist.push(tombstoned);
        return tombstoned;
      }
      return tag;
    });

    const bookmarksToPersist: Bookmark[] = [];
    const nextBookmarks = this._rawBookmarks().map((bm) => {
      const referencesDup =
        bm.tagIds.some((tid) => dupSet.has(tid)) ||
        bm.removedTagIds.some((tid) => dupSet.has(tid)) ||
        Object.keys(bm.tagUpdatedAt ?? {}).some((tid) => dupSet.has(tid));

      if (!referencesDup) {
        return bm;
      }

      const nextTagIds = Array.from(
        new Set(bm.tagIds.map((tid) => (dupSet.has(tid) ? keepTagId : tid))),
      );
      const activeSet = new Set(nextTagIds);
      const nextRemoved = Array.from(
        new Set(
          bm.removedTagIds
            .map((tid) => (dupSet.has(tid) ? keepTagId : tid))
            .filter((tid) => !activeSet.has(tid)),
        ),
      );

      let nextTagUpdatedAt: Record<string, number> | undefined;
      if (bm.tagUpdatedAt) {
        const remapped: Record<string, number> = {};
        for (const [tid, ts] of Object.entries(bm.tagUpdatedAt)) {
          const target = dupSet.has(tid) ? keepTagId : tid;
          remapped[target] = Math.max(remapped[target] ?? 0, ts);
        }
        nextTagUpdatedAt = remapped;
      }

      const updated: Bookmark = {
        ...bm,
        tagIds: nextTagIds,
        removedTagIds: nextRemoved,
        updatedAt: now,
        ...(nextTagUpdatedAt ? { tagUpdatedAt: nextTagUpdatedAt } : {}),
      };
      bookmarksToPersist.push(updated);
      return updated;
    });

    this._rawTags.set(nextTags);
    if (tagsToPersist.length > 0) {
      await this.db.putTags(tagsToPersist);
    }

    if (bookmarksToPersist.length > 0) {
      this._rawBookmarks.set(nextBookmarks);
      await this.db.putBookmarks(bookmarksToPersist);
    }

    this.markLocalMutation();
    return {
      bookmarksUpdated: bookmarksToPersist.length,
      tagsRemoved: dupTags.length,
    };
  }

  /**
   * Merges duplicate bookmarks sharing the same URL into a single chosen bookmark:
   * - Keeps `keepBookmarkId` (preserving its URL, title, and ID).
   * - Fills `description` if the kept bookmark has none yet.
   * - Carries over tags from the discarded duplicates (add-only, respecting `removedTagIds`).
   * - Rewrites all `usage_events` referencing discarded IDs to `keepBookmarkId` and preserves usage totals.
   * - Soft-deletes the duplicate bookmarks.
   */
  async mergeDuplicateBookmarks(
    keepBookmarkId: string,
    duplicateBookmarkIds: readonly string[],
  ): Promise<{ bookmarksRemoved: number; eventsReassigned: number }> {
    await this.whenReady;
    const dupSet = new Set(duplicateBookmarkIds.filter((id) => id !== keepBookmarkId));
    if (dupSet.size === 0) {
      return { bookmarksRemoved: 0, eventsReassigned: 0 };
    }

    const rawBookmarks = this._rawBookmarks();
    const keepBm = rawBookmarks.find((b) => b.id === keepBookmarkId && b.deletedAt === null);
    if (!keepBm) {
      return { bookmarksRemoved: 0, eventsReassigned: 0 };
    }

    const dupBms = rawBookmarks.filter((b) => dupSet.has(b.id) && b.deletedAt === null);
    if (dupBms.length === 0) {
      return { bookmarksRemoved: 0, eventsReassigned: 0 };
    }

    const now = Date.now();
    const personal = this.personalDeviceIdSet();
    const prevEventsByBm = this.eventCountsByBookmark();

    // 1. Rewrite usage_events pointing at discarded bookmarks to keepBookmarkId
    const eventsToPersist: UsageEvent[] = [];
    const nextEvents = this._usageEvents().map((ev) => {
      if (dupSet.has(ev.bookmarkId)) {
        const reassigned: UsageEvent = { ...ev, bookmarkId: keepBookmarkId };
        eventsToPersist.push(reassigned);
        return reassigned;
      }
      return ev;
    });

    // 2. Carry over empty description, media URLs, add-only tags, and usage totals
    const fallbackDesc =
      keepBm.description || dupBms.find((b) => b.description.trim())?.description.trim() || '';
    const fallbackImageUrl =
      keepBm.imageUrl || dupBms.find((b) => b.imageUrl)?.imageUrl || undefined;
    const fallbackIconUrl = keepBm.iconUrl || dupBms.find((b) => b.iconUrl)?.iconUrl || undefined;

    const incomingTagIds: string[] = [];
    for (const dup of dupBms) {
      for (const tid of dup.tagIds) {
        incomingTagIds.push(tid);
      }
    }
    const mergedTagIds = mergeBookmarkTagsAddOnly(keepBm, incomingTagIds);

    // Combine usage counters cleanly:
    // - Personal devices: sum legacy non-event remainders + total reassigned event count for keepBookmarkId
    // - Other devices: Math.max per deviceId (since other peers' clicks aren't in local usage_events)
    const combinedUsage: Record<string, number> = { ...keepBm.usage };
    const allInvolved = [keepBm, ...dupBms];
    const allDeviceIds = new Set<string>();
    for (const bm of allInvolved) {
      for (const devId of Object.keys(bm.usage)) {
        allDeviceIds.add(devId);
      }
    }
    for (const ev of nextEvents) {
      if (ev.bookmarkId === keepBookmarkId) {
        allDeviceIds.add(ev.deviceId);
      }
    }

    for (const devId of allDeviceIds) {
      if (personal.has(devId)) {
        let legacyExtra = 0;
        for (const bm of allInvolved) {
          const bmUsage = bm.usage[devId] ?? 0;
          const bmEventCount = prevEventsByBm.get(bm.id)?.get(devId) ?? 0;
          if (bmUsage > bmEventCount) {
            legacyExtra += bmUsage - bmEventCount;
          }
        }
        let reassignedEventCount = 0;
        for (const ev of nextEvents) {
          if (ev.bookmarkId === keepBookmarkId && ev.deviceId === devId) {
            reassignedEventCount++;
          }
        }
        const totalForDev = reassignedEventCount + legacyExtra;
        if (totalForDev > 0) {
          combinedUsage[devId] = totalForDev;
        }
      } else {
        let maxOther = combinedUsage[devId] ?? 0;
        for (const dup of dupBms) {
          const val = dup.usage[devId] ?? 0;
          if (val > maxOther) {
            maxOther = val;
          }
        }
        if (maxOther > 0) {
          combinedUsage[devId] = maxOther;
        }
      }
    }

    const nextTagUpdatedAt: Record<string, number> = { ...(keepBm.tagUpdatedAt ?? {}) };
    const prevKeepTagSet = new Set(keepBm.tagIds);
    for (const tid of mergedTagIds) {
      if (!prevKeepTagSet.has(tid)) {
        nextTagUpdatedAt[tid] = now;
      }
    }

    const descChanged = fallbackDesc !== keepBm.description;
    const imageChanged = (fallbackImageUrl ?? '') !== (keepBm.imageUrl ?? '');
    const iconChanged = (fallbackIconUrl ?? '') !== (keepBm.iconUrl ?? '');
    const updatedKeep: Bookmark = {
      ...keepBm,
      description: fallbackDesc,
      ...(fallbackImageUrl ? { imageUrl: fallbackImageUrl } : {}),
      ...(fallbackIconUrl ? { iconUrl: fallbackIconUrl } : {}),
      tagIds: mergedTagIds,
      usage: combinedUsage,
      updatedAt: now,
      fieldUpdatedAt: {
        url: keepBm.fieldUpdatedAt?.url ?? keepBm.updatedAt,
        title: keepBm.fieldUpdatedAt?.title ?? keepBm.updatedAt,
        description: descChanged ? now : (keepBm.fieldUpdatedAt?.description ?? keepBm.updatedAt),
        ...(descChanged
          ? { descriptionPrevHash: hashText(keepBm.description) }
          : keepBm.fieldUpdatedAt?.descriptionPrevHash
            ? { descriptionPrevHash: keepBm.fieldUpdatedAt.descriptionPrevHash }
            : {}),
        imageUrl: imageChanged ? now : (keepBm.fieldUpdatedAt?.imageUrl ?? keepBm.updatedAt),
        iconUrl: iconChanged ? now : (keepBm.fieldUpdatedAt?.iconUrl ?? keepBm.updatedAt),
      },
      ...(Object.keys(nextTagUpdatedAt).length > 0 ? { tagUpdatedAt: nextTagUpdatedAt } : {}),
    };

    const bookmarksToPersist: Bookmark[] = [updatedKeep];
    const nextBookmarks = rawBookmarks.map((bm) => {
      if (bm.id === keepBookmarkId) {
        return updatedKeep;
      }
      if (dupSet.has(bm.id) && bm.deletedAt === null) {
        const tombstoned: Bookmark = {
          ...bm,
          deletedAt: now,
          updatedAt: now,
        };
        bookmarksToPersist.push(tombstoned);
        return tombstoned;
      }
      return bm;
    });

    if (eventsToPersist.length > 0) {
      this._usageEvents.set(nextEvents);
      await this.db.putUsageEvents(eventsToPersist);
    }

    this._rawBookmarks.set(nextBookmarks);
    await this.db.putBookmarks(bookmarksToPersist);

    this.markLocalMutation();
    return {
      bookmarksRemoved: dupBms.length,
      eventsReassigned: eventsToPersist.length,
    };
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

    if (createdTags.length > 0 || toInsert.length > 0) {
      this.markLocalMutation();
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
      usageEvents: this._usageEvents(),
      personalDeviceIds: this._personalDeviceIds(),
    };
  }

  async importBackup(
    backup: AnyLibraryBackup,
  ): Promise<{ bookmarksMerged: number; tagsMerged: number }> {
    await this.whenReady;

    let incomingBookmarks: readonly Bookmark[];
    let incomingTags: readonly Tag[];
    let incomingUsageEvents: readonly UsageEvent[] | undefined;
    let incomingPersonalDeviceIds: readonly string[] | undefined;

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
      incomingUsageEvents = backup.usageEvents;
      incomingPersonalDeviceIds = backup.personalDeviceIds;
    } else {
      throw new Error('Unsupported backup format version.');
    }

    const result = mergeSyncSnapshot(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
        usageEvents: this._usageEvents(),
        personalDeviceIds: this._personalDeviceIds(),
      },
      {
        version: 2,
        scope: { kind: 'personal' },
        senderDeviceId: backup.deviceId || 'backup',
        sentAt: backup.exportedAt || Date.now(),
        bookmarks: incomingBookmarks,
        tags: incomingTags,
        ...(incomingUsageEvents ? { usageEvents: incomingUsageEvents } : {}),
        ...(incomingPersonalDeviceIds ? { personalDeviceIds: incomingPersonalDeviceIds } : {}),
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

    if (result.changedUsageEvents.length > 0) {
      this._usageEvents.set(result.usageEvents);
      await this.db.putUsageEvents(result.changedUsageEvents);
    }

    if (result.personalDeviceIdsChanged) {
      this._personalDeviceIds.set(result.personalDeviceIds);
      await this.db.setMeta(PERSONAL_DEVICES_META_KEY, result.personalDeviceIds);
    }

    if (
      result.changedTags.length > 0 ||
      result.changedBookmarks.length > 0 ||
      result.changedUsageEvents.length > 0 ||
      result.personalDeviceIdsChanged
    ) {
      this.markLocalMutation();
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
        usageEvents: this._usageEvents(),
        personalDeviceIds: this._personalDeviceIds(),
      },
      scope,
      this._deviceId(),
    );
  }

  async applySyncSnapshot(
    incoming: SyncSnapshot,
    scope: SyncScope,
    options?: { readonly notifyLocalMutation?: boolean },
  ): Promise<SyncMergeSummary> {
    await this.whenReady;
    const result = mergeSyncSnapshot(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
        usageEvents: this._usageEvents(),
        personalDeviceIds: this._personalDeviceIds(),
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

    if (result.changedUsageEvents.length > 0) {
      this._usageEvents.set(result.usageEvents);
      await this.db.putUsageEvents(result.changedUsageEvents);
    }

    if (result.personalDeviceIdsChanged) {
      this._personalDeviceIds.set(result.personalDeviceIds);
      await this.db.setMeta(PERSONAL_DEVICES_META_KEY, result.personalDeviceIds);
    }

    const didChange =
      result.changedTags.length > 0 ||
      result.changedBookmarks.length > 0 ||
      result.changedUsageEvents.length > 0 ||
      result.personalDeviceIdsChanged;

    if (didChange) {
      if (options?.notifyLocalMutation !== false) {
        this.markLocalMutation();
      } else {
        this.broadcastDbUpdated(false);
      }
    }

    return result.summary;
  }

  async computeStateHash(scope: SyncScope): Promise<string> {
    await this.whenReady;
    return computeScopeStateHash(
      {
        bookmarks: this._rawBookmarks(),
        tags: this._rawTags(),
        usageEvents: this._usageEvents(),
        personalDeviceIds: this._personalDeviceIds(),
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
        usageEvents: this._usageEvents(),
        personalDeviceIds: this._personalDeviceIds(),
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

    // Add-only Tag save with lowercase-label deduplication:
    // - Preserve existing local label casing & isCollection (never promote).
    // - Only fill tag description when local has none.
    const tagMap = new Map(this._rawTags().map((t) => [t.id, t]));
    const activeLocalTagByKey = new Map<string, Tag>();
    for (const tag of tagMap.values()) {
      if (tag.deletedAt === null) {
        const key = normalizeTagLookupKey(tag.label);
        if (!activeLocalTagByKey.has(key)) {
          activeLocalTagByKey.set(key, tag);
        }
      }
    }

    const incomingTagMap = new Map(incomingTags.map((t) => [t.id, t]));
    if (collectionTag && !incomingTagMap.has(collectionTag.id)) {
      incomingTagMap.set(collectionTag.id, { ...collectionTag, deletedAt: null });
    }

    const tagIdRemap = new Map<string, string>();
    const tagsToPersist: Tag[] = [];
    let tagsAdded = 0;

    for (const tid of neededTagIds) {
      const candidate = incomingTagMap.get(tid);
      const localById = tagMap.get(tid);
      const activeById = localById && localById.deletedAt === null ? localById : undefined;
      const localByKey = candidate
        ? activeLocalTagByKey.get(normalizeTagLookupKey(candidate.label))
        : undefined;
      const matched = activeById ?? localByKey;

      if (matched) {
        tagIdRemap.set(tid, matched.id);
        if (candidate && !matched.description && candidate.description) {
          const enriched: Tag = {
            ...matched,
            description: candidate.description,
            updatedAt: Math.max(matched.updatedAt, candidate.updatedAt),
          };
          tagMap.set(matched.id, enriched);
          activeLocalTagByKey.set(normalizeTagLookupKey(enriched.label), enriched);
          tagsToPersist.push(enriched);
        }
        continue;
      }

      if (candidate) {
        const cleanTag: Tag = {
          ...candidate,
          isCollection: collectionTag
            ? candidate.id === collectionTag.id && candidate.isCollection
            : false,
          deletedAt: null,
        };
        tagMap.set(cleanTag.id, cleanTag);
        activeLocalTagByKey.set(normalizeTagLookupKey(cleanTag.label), cleanTag);
        tagsToPersist.push(cleanTag);
        tagsAdded++;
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
      const bmByUrl = new Map<string, Bookmark>();
      for (const bm of bmMap.values()) {
        const key = normalizeUrl(bm.url) ?? bm.url;
        const existing = bmByUrl.get(key);
        if (!existing || (existing.deletedAt !== null && bm.deletedAt === null)) {
          bmByUrl.set(key, bm);
        }
      }
      const toPersist: Bookmark[] = [];

      for (const item of approvedBookmarks) {
        const remappedTagIds = Array.from(
          new Set(item.tagIds.map((tid) => tagIdRemap.get(tid) ?? tid)),
        );
        const existingById = bmMap.get(item.id);
        const normalizedItemUrl = normalizeUrl(item.url) ?? item.url;
        const existingByUrl = bmByUrl.get(normalizedItemUrl);
        const existing = existingById ?? existingByUrl;

        if (!existing) {
          if (item.deletedAt !== null) {
            continue;
          }
          const fresh: Bookmark = {
            ...item,
            url: normalizedItemUrl,
            tagIds: remappedTagIds,
            removedTagIds: [],
          };
          bmMap.set(fresh.id, fresh);
          bmByUrl.set(normalizedItemUrl, fresh);
          toPersist.push(fresh);
          bookmarksAdded++;
        } else {
          if (existing.deletedAt !== null) {
            // Stay deleted locally
            continue;
          }
          const sameUrl = (normalizeUrl(existing.url) ?? existing.url) === normalizedItemUrl;
          const nextImageUrl = existing.imageUrl || item.imageUrl;
          const nextIconUrl = existing.iconUrl || item.iconUrl;
          const merged: Bookmark = {
            ...existing,
            url: sameUrl ? existing.url : item.url,
            title: sameUrl ? existing.title : item.title,
            description: existing.description || item.description,
            ...(nextImageUrl ? { imageUrl: nextImageUrl } : {}),
            ...(nextIconUrl ? { iconUrl: nextIconUrl } : {}),
            tagIds: mergeBookmarkTagsAddOnly(existing, remappedTagIds),
            removedTagIds: existing.removedTagIds,
            deletedAt: existingById ? item.deletedAt : existing.deletedAt,
            updatedAt: Math.max(existing.updatedAt, item.updatedAt),
            usage: mergeUsageCounters(existing.usage, item.usage),
          };
          bmMap.set(merged.id, merged);
          bmByUrl.set(normalizeUrl(merged.url) ?? merged.url, merged);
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

    if (tagsAdded > 0 || bookmarksAdded > 0 || bookmarksUpdated > 0 || bookmarksDeleted > 0) {
      this.markLocalMutation();
    }

    return {
      bookmarksAdded,
      bookmarksUpdated,
      bookmarksDeleted,
      tagsAdded,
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

    const savedPersonalIds = await this.db.getMeta<string[]>(PERSONAL_DEVICES_META_KEY);
    const personalIds = Array.from(
      new Set([deviceId, ...(Array.isArray(savedPersonalIds) ? savedPersonalIds : [])]),
    );
    if (!savedPersonalIds || personalIds.length !== savedPersonalIds.length) {
      await this.db.setMeta(PERSONAL_DEVICES_META_KEY, personalIds);
    }
    this._personalDeviceIds.set(personalIds);

    const [bookmarks, tags, usageEvents] = await Promise.all([
      this.db.getAllBookmarks(),
      this.db.getAllTags(),
      this.db.getAllUsageEvents(),
    ]);

    this._usageEvents.set(usageEvents);

    const hasLegacyBookmarks = bookmarks.some((b) =>
      Array.isArray((b as unknown as LegacyV1Bookmark).tags),
    );
    if (hasLegacyBookmarks) {
      const migrated = migrateV1Data(bookmarks, [], tags);
      this._rawBookmarks.set(migrated.bookmarks);
      this._rawTags.set(migrated.tags);
      await Promise.all([this.db.putTags(migrated.tags), this.db.putBookmarks(migrated.bookmarks)]);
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
