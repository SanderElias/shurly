import {
  Bookmark,
  deriveTitleFromUrl,
  formatHumanReadableUrl,
  normalizeUrl,
} from '../models/bookmark.model';
import {
  PendingBookmarkChange,
  SyncMergeSummary,
  SyncReviewDiff,
  SyncScope,
  SyncSnapshot,
} from '../models/sync.model';
import { Tag, normalizeTagLabel } from '../models/tag.model';

export interface LibraryStateSnapshot {
  readonly bookmarks: readonly Bookmark[];
  readonly tags: readonly Tag[];
}

export interface SyncMergeResult {
  readonly bookmarks: Bookmark[];
  readonly tags: Tag[];
  readonly changedBookmarks: Bookmark[];
  readonly changedTags: Tag[];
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

function uniqueStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = typeof item === 'string' ? item.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function setsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((item) => setA.has(item));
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
    setsEqual(a.tagIds, b.tagIds) &&
    setsEqual(a.removedTagIds, b.removedTagIds) &&
    usageEquals(a.usage, b.usage)
  );
}

function tagsEqual(a: Tag, b: Tag): boolean {
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.description === b.description &&
    a.isCollection === b.isCollection &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt
  );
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
    tagIds: uniqueStrings(incoming.tagIds ?? []),
    removedTagIds: uniqueStrings(incoming.removedTagIds ?? []),
    createdAt,
    updatedAt,
    deletedAt,
    usage: mergeUsageCounters({}, incoming.usage ?? {}),
    ...(typeof incoming.createdBy === 'string' && incoming.createdBy.trim()
      ? { createdBy: incoming.createdBy.trim() }
      : {}),
  };
}

function sanitizeIncomingTag(incoming: Tag): Tag | null {
  if (!incoming || typeof incoming.id !== 'string' || !incoming.id.trim()) {
    return null;
  }
  const label = normalizeTagLabel(incoming.label ?? '');
  if (!label) {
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
    label,
    description: incoming.description?.trim() ?? '',
    isCollection: Boolean(incoming.isCollection),
    createdAt,
    updatedAt,
    deletedAt,
  };
}

function shouldIncomingBookmarkWin(local: Bookmark, incoming: Bookmark): boolean {
  if (incoming.updatedAt !== local.updatedAt) {
    return incoming.updatedAt > local.updatedAt;
  }
  if ((incoming.deletedAt !== null) !== (local.deletedAt !== null)) {
    return incoming.deletedAt !== null;
  }
  const incomingKey = `${incoming.url}|${incoming.title}`;
  const localKey = `${local.url}|${local.title}`;
  return incomingKey > localKey;
}

function shouldIncomingTagWin(local: Tag, incoming: Tag): boolean {
  if (incoming.updatedAt !== local.updatedAt) {
    return incoming.updatedAt > local.updatedAt;
  }
  if ((incoming.deletedAt !== null) !== (local.deletedAt !== null)) {
    return incoming.deletedAt !== null;
  }
  return `${incoming.label}|${incoming.isCollection}` > `${local.label}|${local.isCollection}`;
}

/**
 * Merges peer tags onto a local bookmark in a Shared Collection room:
 * strictly add-only, never removing local tags and never re-adding tags recorded in `removedTagIds`.
 */
export function mergeBookmarkTagsAddOnly(
  local: Bookmark,
  incomingTagIds: readonly string[],
): string[] {
  const removed = new Set(local.removedTagIds);
  const next = new Set(local.tagIds);
  for (const tagId of incomingTagIds) {
    if (!removed.has(tagId)) {
      next.add(tagId);
    }
  }
  return Array.from(next);
}

/**
 * Builds a strictly scoped snapshot ready to transmit over any P2P transport.
 *
 * - `personal` scope includes all bookmarks and tags (with tombstones).
 * - `collection` scope includes ONLY bookmarks carrying `scope.collectionId`
 *   in `tagIds`, plus the Tag definitions referenced by those bookmarks and the
 *   collection tag itself. Unrelated bookmarks never leave the device.
 */
export function extractSyncSnapshot(
  state: LibraryStateSnapshot,
  scope: SyncScope,
  localDeviceId: string,
): SyncSnapshot {
  if (scope.kind === 'personal') {
    return {
      version: 2,
      scope: { kind: 'personal' },
      senderDeviceId: localDeviceId,
      sentAt: Date.now(),
      bookmarks: [...state.bookmarks],
      tags: [...state.tags],
    };
  }

  const matchingBookmarks = state.bookmarks.filter((bookmark) =>
    bookmark.tagIds.includes(scope.collectionId),
  );

  const referencedTagIds = new Set<string>([scope.collectionId]);
  for (const bookmark of matchingBookmarks) {
    for (const tagId of bookmark.tagIds) {
      referencedTagIds.add(tagId);
    }
  }

  const matchingTags = state.tags.filter((tag) => referencedTagIds.has(tag.id));
  const collectionTag = matchingTags.find((t) => t.id === scope.collectionId);

  return {
    version: 2,
    scope: {
      kind: 'collection',
      collectionId: scope.collectionId,
      collectionLabel: collectionTag?.label ?? scope.collectionLabel,
      collectionDescription: collectionTag?.description ?? scope.collectionDescription,
    },
    senderDeviceId: localDeviceId,
    sentAt: Date.now(),
    bookmarks: matchingBookmarks,
    tags: matchingTags,
  };
}

/**
 * Deterministically merges an incoming P2P snapshot into local library state.
 *
 * - `personal`: full bidirectional LWW merge across your own devices.
 * - `collection`: equal-peer sync scoped strictly to bookmarks carrying `scope.collectionId`;
 *   tags are add-only (respecting `removedTagIds`), and existing local tag labels/descriptions
 *   remain personal and are never overwritten by peers.
 */
export function mergeSyncSnapshot(
  localState: LibraryStateSnapshot,
  incoming: SyncSnapshot,
  scope: SyncScope,
): SyncMergeResult {
  if (incoming.version !== 2) {
    throw new Error('Unsupported sync snapshot version.');
  }

  const bookmarkMap = new Map(localState.bookmarks.map((b) => [b.id, b]));
  const tagMap = new Map(localState.tags.map((t) => [t.id, t]));
  const changedBookmarks = new Map<string, Bookmark>();
  const changedTags = new Map<string, Tag>();

  let bookmarksAdded = 0;
  let bookmarksUpdated = 0;
  let bookmarksDeleted = 0;
  let tagsAdded = 0;
  let tagsUpdated = 0;
  let tagsDeleted = 0;
  let rejectedCount = 0;

  if (scope.kind === 'personal') {
    for (const rawTag of incoming.tags ?? []) {
      const clean = sanitizeIncomingTag(rawTag);
      if (!clean) {
        rejectedCount++;
        continue;
      }

      const local = tagMap.get(clean.id);
      if (!local) {
        tagMap.set(clean.id, clean);
        changedTags.set(clean.id, clean);
        if (clean.deletedAt === null) {
          tagsAdded++;
        }
      } else if (shouldIncomingTagWin(local, clean) && !tagsEqual(local, clean)) {
        tagMap.set(clean.id, clean);
        changedTags.set(clean.id, clean);
        if (local.deletedAt === null && clean.deletedAt !== null) {
          tagsDeleted++;
        } else {
          tagsUpdated++;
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
      tags: Array.from(tagMap.values()),
      changedBookmarks: Array.from(changedBookmarks.values()),
      changedTags: Array.from(changedTags.values()),
      summary: {
        bookmarksAdded,
        bookmarksUpdated,
        bookmarksDeleted,
        tagsAdded,
        tagsUpdated,
        tagsDeleted,
        rejectedCount,
      },
    };
  }

  // --- Shared Collection Sync (Equal Peers) ---
  const collectionId = scope.collectionId;
  const acceptedTagIds = new Set<string>([collectionId]);

  for (const rawBookmark of incoming.bookmarks ?? []) {
    const clean = sanitizeIncomingBookmark(rawBookmark);
    if (!clean || !clean.tagIds.includes(collectionId)) {
      rejectedCount++;
      continue;
    }

    const local = bookmarkMap.get(clean.id);
    if (!local) {
      const fresh: Bookmark = {
        ...clean,
        removedTagIds: [],
      };
      bookmarkMap.set(fresh.id, fresh);
      changedBookmarks.set(fresh.id, fresh);
      for (const tid of fresh.tagIds) {
        acceptedTagIds.add(tid);
      }
      if (fresh.deletedAt === null) {
        bookmarksAdded++;
      }
    } else {
      const winner = shouldIncomingBookmarkWin(local, clean) ? clean : local;
      const mergedTagIds = mergeBookmarkTagsAddOnly(local, clean.tagIds);
      const merged: Bookmark = {
        ...winner,
        tagIds: mergedTagIds,
        removedTagIds: local.removedTagIds,
        usage: mergeUsageCounters(local.usage, clean.usage),
      };
      for (const tid of merged.tagIds) {
        acceptedTagIds.add(tid);
      }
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

  // Add-only Tag sync: add unknown referenced tags locally; NEVER overwrite personal labels/descriptions!
  for (const rawTag of incoming.tags ?? []) {
    const clean = sanitizeIncomingTag(rawTag);
    if (!clean || !acceptedTagIds.has(clean.id)) {
      continue;
    }
    if (tagMap.has(clean.id)) {
      // Preserve local user's personal label, description, and isCollection setting.
      continue;
    }
    const localTag: Tag = {
      ...clean,
      isCollection: clean.id === collectionId,
      deletedAt: null,
    };
    tagMap.set(localTag.id, localTag);
    changedTags.set(localTag.id, localTag);
    tagsAdded++;
  }

  // Ensure the shared collection tag itself exists if advertised by scope metadata.
  if (!tagMap.has(collectionId) && scope.collectionLabel) {
    const now = Date.now();
    const fallbackCollectionTag: Tag = {
      id: collectionId,
      label: normalizeTagLabel(scope.collectionLabel) || 'Shared Collection',
      description: scope.collectionDescription?.trim() ?? '',
      isCollection: true,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    tagMap.set(collectionId, fallbackCollectionTag);
    changedTags.set(collectionId, fallbackCollectionTag);
    tagsAdded++;
  }

  return {
    bookmarks: Array.from(bookmarkMap.values()),
    tags: Array.from(tagMap.values()),
    changedBookmarks: Array.from(changedBookmarks.values()),
    changedTags: Array.from(changedTags.values()),
    summary: {
      bookmarksAdded,
      bookmarksUpdated,
      bookmarksDeleted,
      tagsAdded,
      tagsUpdated,
      tagsDeleted,
      rejectedCount,
    },
  };
}

/**
 * Computes a short deterministic fingerprint of the local state for a given sync scope.
 */
export function computeScopeStateHash(state: LibraryStateSnapshot, scope: SyncScope): string {
  const snapshot = extractSyncSnapshot(state, scope, '');
  const parts: string[] = [];

  for (const tag of [...snapshot.tags].sort((a, b) => a.id.localeCompare(b.id))) {
    parts.push(`t:${tag.id}:${tag.updatedAt}:${tag.deletedAt ?? 0}:${tag.label}:${tag.isCollection ? 1 : 0}`);
  }
  for (const bm of [...snapshot.bookmarks].sort((a, b) => a.id.localeCompare(b.id))) {
    const usageTotal = Object.values(bm.usage).reduce((sum, n) => sum + (n > 0 ? n : 0), 0);
    parts.push(`b:${bm.id}:${bm.updatedAt}:${bm.deletedAt ?? 0}:${bm.tagIds.join(',')}:${usageTotal}`);
  }

  const input = parts.join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Computes a reviewable diff for Shared Collection sync without mutating local state.
 */
export function computeSyncReviewDiff(
  localState: LibraryStateSnapshot,
  incoming: SyncSnapshot,
  scope: Extract<SyncScope, { kind: 'collection' }>,
): SyncReviewDiff {
  const merged = mergeSyncSnapshot(localState, incoming, scope);
  const localBookmarkMap = new Map(localState.bookmarks.map((b) => [b.id, b]));
  const resolvedTagMap = new Map(merged.tags.map((t) => [t.id, t]));
  const collectionTag = resolvedTagMap.get(scope.collectionId) ?? null;
  const senderId = incoming.senderDeviceId || 'peer';

  const resolveLabels = (tagIds: readonly string[]): string[] =>
    tagIds
      .map((id) => resolvedTagMap.get(id)?.label)
      .filter((label): label is string => Boolean(label));

  const items: PendingBookmarkChange[] = [];

  for (const candidate of merged.changedBookmarks) {
    const previous = localBookmarkMap.get(candidate.id) ?? null;

    if (!previous) {
      if (candidate.deletedAt !== null) {
        continue;
      }
      const readable = formatHumanReadableUrl(candidate.url);
      items.push({
        id: candidate.id,
        kind: 'new',
        bookmark: candidate,
        previous: null,
        urlChanged: false,
        titleChanged: false,
        tagsChanged: false,
        fromPeerId: senderId,
        readableHost: readable.host,
        readablePath: readable.path,
        isPunycode: readable.isPunycode,
        tagLabels: resolveLabels(candidate.tagIds),
      });
      continue;
    }

    const urlChanged = previous.url !== candidate.url;
    const titleChanged = previous.title !== candidate.title;
    const descChanged = previous.description !== candidate.description;
    const tagsChanged = !setsEqual(previous.tagIds, candidate.tagIds);
    const deletedNow = previous.deletedAt === null && candidate.deletedAt !== null;
    const restoredNow = previous.deletedAt !== null && candidate.deletedAt === null;

    if (
      !urlChanged &&
      !titleChanged &&
      !descChanged &&
      !tagsChanged &&
      !deletedNow &&
      !restoredNow
    ) {
      continue;
    }

    const readable = formatHumanReadableUrl(candidate.url);
    items.push({
      id: candidate.id,
      kind: deletedNow ? 'deleted' : restoredNow ? 'new' : 'changed',
      bookmark: candidate,
      previous,
      urlChanged,
      titleChanged,
      tagsChanged,
      fromPeerId: senderId,
      readableHost: readable.host,
      readablePath: readable.path,
      isPunycode: readable.isPunycode,
      tagLabels: resolveLabels(candidate.tagIds),
    });
  }

  return {
    collectionTag,
    incomingTags: merged.changedTags,
    items,
    rejectedCount: merged.summary.rejectedCount,
  };
}
