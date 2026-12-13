import {
  Bookmark,
  deriveTitleFromUrl,
  normalizeTags,
  normalizeUrl,
} from '../models/bookmark.model';
import { Collection } from '../models/collection.model';
import { SyncMergeSummary, SyncScope, SyncSnapshot } from '../models/sync.model';

export interface LibraryStateSnapshot {
  readonly bookmarks: readonly Bookmark[];
  readonly collections: readonly Collection[];
}

export interface SyncMergeResult {
  readonly bookmarks: Bookmark[];
  readonly collections: Collection[];
  readonly changedBookmarks: Bookmark[];
  readonly changedCollections: Collection[];
  readonly summary: SyncMergeSummary;
}

export function mergeUsageCounters(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const [peerId, count] of Object.entries(a)) {
    if (Number.isFinite(count) && count > 0) {
      merged[peerId] = count;
    }
  }
  for (const [peerId, count] of Object.entries(b)) {
    if (!Number.isFinite(count) || count <= 0) {
      continue;
    }
    const prev = merged[peerId] ?? 0;
    merged[peerId] = Math.max(prev, count);
  }
  return merged;
}

function usageEquals(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function bookmarksEqual(a: Bookmark, b: Bookmark): boolean {
  return (
    a.id === b.id &&
    a.url === b.url &&
    a.title === b.title &&
    a.description === b.description &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    arraysEqual(a.tags, b.tags) &&
    usageEquals(a.usage, b.usage)
  );
}

function collectionsEqual(a: Collection, b: Collection): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.description === b.description &&
    a.shareMode === b.shareMode &&
    a.ownerId === b.ownerId &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    arraysEqual(a.tags, b.tags)
  );
}

function bookmarkHasAnyTag(bookmarkTags: readonly string[], allowedTags: readonly string[]): boolean {
  if (allowedTags.length === 0 || bookmarkTags.length === 0) {
    return false;
  }
  const allowed = new Set(allowedTags);
  return bookmarkTags.some((tag) => allowed.has(tag));
}

function sanitizeIncomingBookmark(incoming: Bookmark): Bookmark | null {
  if (!incoming || typeof incoming.id !== 'string' || !incoming.id.trim()) {
    return null;
  }
  const normalizedUrl = normalizeUrl(incoming.url ?? '');
  if (!normalizedUrl) {
    return null;
  }
  const createdAt = Number.isFinite(incoming.createdAt) ? incoming.createdAt : Date.now();
  const updatedAt = Number.isFinite(incoming.updatedAt) ? incoming.updatedAt : createdAt;
  const deletedAt =
    incoming.deletedAt !== null && Number.isFinite(incoming.deletedAt)
      ? incoming.deletedAt
      : null;

  return {
    id: incoming.id.trim(),
    url: normalizedUrl,
    title: incoming.title?.trim() || deriveTitleFromUrl(normalizedUrl),
    description: incoming.description?.trim() ?? '',
    tags: normalizeTags(incoming.tags ?? []),
    createdAt,
    updatedAt,
    deletedAt,
    usage: mergeUsageCounters({}, incoming.usage ?? {}),
  };
}

function sanitizeIncomingCollection(
  incoming: Collection,
  fallbackOwnerId: string,
): Collection | null {
  if (!incoming || typeof incoming.id !== 'string' || !incoming.id.trim()) {
    return null;
  }
  const name = incoming.name?.trim();
  if (!name) {
    return null;
  }
  const tags = normalizeTags(incoming.tags ?? []);
  if (tags.length === 0 && incoming.deletedAt === null) {
    return null;
  }
  const createdAt = Number.isFinite(incoming.createdAt) ? incoming.createdAt : Date.now();
  const updatedAt = Number.isFinite(incoming.updatedAt) ? incoming.updatedAt : createdAt;
  const deletedAt =
    incoming.deletedAt !== null && Number.isFinite(incoming.deletedAt)
      ? incoming.deletedAt
      : null;

  return {
    id: incoming.id.trim(),
    name,
    description: incoming.description?.trim() ?? '',
    tags,
    shareMode: incoming.shareMode === 'collaborative' ? 'collaborative' : 'readonly',
    ownerId: incoming.ownerId?.trim() || fallbackOwnerId,
    createdAt,
    updatedAt,
    deletedAt,
  };
}

/**
 * Deterministic LWW tie-breaker when timestamps are equal so both peers converge identically.
 */
function shouldIncomingBookmarkWin(local: Bookmark, incoming: Bookmark): boolean {
  if (incoming.updatedAt !== local.updatedAt) {
    return incoming.updatedAt > local.updatedAt;
  }
  // Prefer tombstone over live on exact timestamp tie so deletes don't resurrect unpredictably.
  if ((incoming.deletedAt !== null) !== (local.deletedAt !== null)) {
    return incoming.deletedAt !== null;
  }
  const incomingKey = `${incoming.url}|${incoming.title}|${incoming.tags.join(',')}`;
  const localKey = `${local.url}|${local.title}|${local.tags.join(',')}`;
  return incomingKey > localKey;
}

function shouldIncomingCollectionWin(local: Collection, incoming: Collection): boolean {
  if (incoming.updatedAt !== local.updatedAt) {
    return incoming.updatedAt > local.updatedAt;
  }
  if ((incoming.deletedAt !== null) !== (local.deletedAt !== null)) {
    return incoming.deletedAt !== null;
  }
  const incomingKey = `${incoming.name}|${incoming.shareMode}|${incoming.tags.join(',')}`;
  const localKey = `${local.name}|${local.shareMode}|${local.tags.join(',')}`;
  return incomingKey > localKey;
}

/**
 * Builds a strictly scoped snapshot ready to transmit over any P2P transport.
 *
 * - `personal` scope includes all bookmarks and collections (with tombstones).
 * - `collection` scope includes ONLY that single collection and bookmarks carrying
 *   at least one of its tags (including matching tombstones). Unrelated personal
 *   bookmarks and collections are never included.
 */
export function extractSyncSnapshot(
  state: LibraryStateSnapshot,
  scope: SyncScope,
  localDeviceId: string,
): SyncSnapshot {
  if (scope.kind === 'personal') {
    return {
      version: 1,
      scope: { kind: 'personal' },
      senderDeviceId: localDeviceId,
      sentAt: Date.now(),
      bookmarks: [...state.bookmarks],
      collections: [...state.collections],
    };
  }

  const targetCollection = state.collections.find((c) => c.id === scope.collectionId);
  if (!targetCollection) {
    // Joining peer does not yet have this collection locally.
    return {
      version: 1,
      scope,
      senderDeviceId: localDeviceId,
      sentAt: Date.now(),
      bookmarks: [],
      collections: [],
    };
  }

  const matchingBookmarks = state.bookmarks.filter((bookmark) =>
    bookmarkHasAnyTag(bookmark.tags, targetCollection.tags),
  );

  return {
    version: 1,
    scope: {
      kind: 'collection',
      collectionId: targetCollection.id,
      collectionName: targetCollection.name,
      shareMode: targetCollection.shareMode,
    },
    senderDeviceId: localDeviceId,
    sentAt: Date.now(),
    bookmarks: matchingBookmarks,
    collections: [targetCollection],
  };
}

/**
 * Deterministically merges an incoming P2P snapshot into local library state
 * while strictly enforcing scope isolation, read-only vs collaborative permissions,
 * and creator-only collection tag-rule governance.
 */
export function mergeSyncSnapshot(
  localState: LibraryStateSnapshot,
  incoming: SyncSnapshot,
  scope: SyncScope,
  localDeviceId: string,
): SyncMergeResult {
  if (incoming.version !== 1) {
    throw new Error('Unsupported sync snapshot version.');
  }

  const bookmarkMap = new Map(localState.bookmarks.map((b) => [b.id, b]));
  const collectionMap = new Map(localState.collections.map((c) => [c.id, c]));
  const changedBookmarks = new Map<string, Bookmark>();
  const changedCollections = new Map<string, Collection>();

  let bookmarksAdded = 0;
  let bookmarksUpdated = 0;
  let bookmarksDeleted = 0;
  let collectionsAdded = 0;
  let collectionsUpdated = 0;
  let collectionsDeleted = 0;
  let rejectedCount = 0;

  if (scope.kind === 'personal') {
    for (const rawCollection of incoming.collections ?? []) {
      const clean = sanitizeIncomingCollection(
        rawCollection,
        incoming.senderDeviceId || localDeviceId,
      );
      if (!clean) {
        rejectedCount++;
        continue;
      }

      const local = collectionMap.get(clean.id);
      if (!local) {
        collectionMap.set(clean.id, clean);
        changedCollections.set(clean.id, clean);
        if (clean.deletedAt === null) {
          collectionsAdded++;
        }
      } else if (shouldIncomingCollectionWin(local, clean) && !collectionsEqual(local, clean)) {
        collectionMap.set(clean.id, clean);
        changedCollections.set(clean.id, clean);
        if (local.deletedAt === null && clean.deletedAt !== null) {
          collectionsDeleted++;
        } else {
          collectionsUpdated++;
        }
      }
    }

    for (const rawBookmark of incoming.bookmarks ?? []) {
      const clean = sanitizeIncomingBookmark(rawBookmark);
      if (!clean) {
        rejectedCount++;
        continue;
      }

      const local = bookmarkMap.get(clean.id);
      if (!local) {
        bookmarkMap.set(clean.id, clean);
        changedBookmarks.set(clean.id, clean);
        if (clean.deletedAt === null) {
          bookmarksAdded++;
        }
      } else {
        const winner = shouldIncomingBookmarkWin(local, clean) ? clean : local;
        const merged: Bookmark = {
          ...winner,
          usage: mergeUsageCounters(local.usage, clean.usage),
        };
        if (!bookmarksEqual(local, merged)) {
          bookmarkMap.set(merged.id, merged);
          changedBookmarks.set(merged.id, merged);
          if (local.deletedAt === null && merged.deletedAt !== null) {
            bookmarksDeleted++;
          } else {
            bookmarksUpdated++;
          }
        }
      }
    }

    return {
      bookmarks: Array.from(bookmarkMap.values()),
      collections: Array.from(collectionMap.values()),
      changedBookmarks: Array.from(changedBookmarks.values()),
      changedCollections: Array.from(changedCollections.values()),
      summary: {
        bookmarksAdded,
        bookmarksUpdated,
        bookmarksDeleted,
        collectionsAdded,
        collectionsUpdated,
        collectionsDeleted,
        rejectedCount,
      },
    };
  }

  // --- Collection-scoped sync ---
  const targetCollectionId = scope.collectionId;
  const senderId = incoming.senderDeviceId?.trim() ?? '';

  for (const rawCollection of incoming.collections ?? []) {
    if (!rawCollection || rawCollection.id !== targetCollectionId) {
      rejectedCount++;
      continue;
    }

    const clean = sanitizeIncomingCollection(rawCollection, senderId || localDeviceId);
    if (!clean) {
      rejectedCount++;
      continue;
    }

    const local = collectionMap.get(clean.id);
    if (!local) {
      // First time receiving this shared collection.
      collectionMap.set(clean.id, clean);
      changedCollections.set(clean.id, clean);
      if (clean.deletedAt === null) {
        collectionsAdded++;
      }
      continue;
    }

    // Creator-only governance: only the collection owner may modify tags, shareMode, ownerId, or deletion.
    const senderIsOwner = senderId.length > 0 && senderId === local.ownerId;
    if (!senderIsOwner) {
      const triedProtectedMutation =
        !arraysEqual(local.tags, clean.tags) ||
        local.shareMode !== clean.shareMode ||
        local.ownerId !== clean.ownerId ||
        local.deletedAt !== clean.deletedAt ||
        local.name !== clean.name ||
        local.description !== clean.description;
      if (triedProtectedMutation) {
        rejectedCount++;
      }
      continue;
    }

    if (shouldIncomingCollectionWin(local, clean) && !collectionsEqual(local, clean)) {
      // Preserve ownerId against accidental blanking.
      const next: Collection = { ...clean, ownerId: local.ownerId };
      collectionMap.set(next.id, next);
      changedCollections.set(next.id, next);
      if (local.deletedAt === null && next.deletedAt !== null) {
        collectionsDeleted++;
      } else {
        collectionsUpdated++;
      }
    }
  }

  const effectiveCollection = collectionMap.get(targetCollectionId);
  if (!effectiveCollection || effectiveCollection.deletedAt !== null) {
    // Reject any bookmarks when collection is missing or deleted.
    rejectedCount += (incoming.bookmarks ?? []).length;
    return {
      bookmarks: Array.from(bookmarkMap.values()),
      collections: Array.from(collectionMap.values()),
      changedBookmarks: Array.from(changedBookmarks.values()),
      changedCollections: Array.from(changedCollections.values()),
      summary: {
        bookmarksAdded,
        bookmarksUpdated,
        bookmarksDeleted,
        collectionsAdded,
        collectionsUpdated,
        collectionsDeleted,
        rejectedCount,
      },
    };
  }

  const senderIsCollectionOwner =
    senderId.length > 0 && senderId === effectiveCollection.ownerId;
  const senderCanWriteBookmarks =
    effectiveCollection.shareMode === 'collaborative' || senderIsCollectionOwner;

  for (const rawBookmark of incoming.bookmarks ?? []) {
    const clean = sanitizeIncomingBookmark(rawBookmark);
    if (!clean) {
      rejectedCount++;
      continue;
    }

    // Strict tag boundary: incoming bookmark MUST match at least one tag of the shared collection.
    if (!bookmarkHasAnyTag(clean.tags, effectiveCollection.tags)) {
      rejectedCount++;
      continue;
    }

    const local = bookmarkMap.get(clean.id);

    if (!senderCanWriteBookmarks) {
      // Read-only collection from a non-owner: reject new bookmarks and content mutations,
      // but allow conflict-free per-device usage counter merges on existing matching bookmarks.
      if (!local) {
        rejectedCount++;
        continue;
      }

      const contentChanged =
        local.url !== clean.url ||
        local.title !== clean.title ||
        local.description !== clean.description ||
        !arraysEqual(local.tags, clean.tags) ||
        local.deletedAt !== clean.deletedAt;

      if (contentChanged) {
        rejectedCount++;
      }

      const mergedUsage = mergeUsageCounters(local.usage, clean.usage);
      if (!usageEquals(local.usage, mergedUsage)) {
        const updated: Bookmark = {
          ...local,
          usage: mergedUsage,
        };
        bookmarkMap.set(updated.id, updated);
        changedBookmarks.set(updated.id, updated);
        bookmarksUpdated++;
      }
      continue;
    }

    if (!local) {
      bookmarkMap.set(clean.id, clean);
      changedBookmarks.set(clean.id, clean);
      if (clean.deletedAt === null) {
        bookmarksAdded++;
      }
    } else {
      const winner = shouldIncomingBookmarkWin(local, clean) ? clean : local;
      const merged: Bookmark = {
        ...winner,
        usage: mergeUsageCounters(local.usage, clean.usage),
      };
      if (!bookmarksEqual(local, merged)) {
        bookmarkMap.set(merged.id, merged);
        changedBookmarks.set(merged.id, merged);
        if (local.deletedAt === null && merged.deletedAt !== null) {
          bookmarksDeleted++;
        } else {
          bookmarksUpdated++;
        }
      }
    }
  }

  return {
    bookmarks: Array.from(bookmarkMap.values()),
    collections: Array.from(collectionMap.values()),
    changedBookmarks: Array.from(changedBookmarks.values()),
    changedCollections: Array.from(changedCollections.values()),
    summary: {
      bookmarksAdded,
      bookmarksUpdated,
      bookmarksDeleted,
      collectionsAdded,
      collectionsUpdated,
      collectionsDeleted,
      rejectedCount,
    },
  };
}
