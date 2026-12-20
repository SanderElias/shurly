import {
  Bookmark,
  UsageEvent,
  deriveTitleFromUrl,
  formatHumanReadableUrl,
  hashText,
  normalizeUrl,
} from '../models/bookmark.model';
import {
  PendingBookmarkChange,
  SyncMergeSummary,
  SyncReviewDiff,
  SyncScope,
  SyncSnapshot,
} from '../models/sync.model';
import { Tag, normalizeTagLabel, normalizeTagLookupKey } from '../models/tag.model';

export interface LibraryStateSnapshot {
  readonly bookmarks: readonly Bookmark[];
  readonly tags: readonly Tag[];
  readonly usageEvents?: readonly UsageEvent[];
  readonly personalDeviceIds?: readonly string[];
}

export interface SyncMergeResult {
  readonly bookmarks: Bookmark[];
  readonly tags: Tag[];
  readonly usageEvents: UsageEvent[];
  readonly personalDeviceIds: string[];
  readonly changedBookmarks: Bookmark[];
  readonly changedTags: Tag[];
  readonly changedUsageEvents: UsageEvent[];
  readonly personalDeviceIdsChanged: boolean;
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
    (a.imageUrl ?? '') === (b.imageUrl ?? '') &&
    (a.iconUrl ?? '') === (b.iconUrl ?? '') &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    setsEqual(a.tagIds, b.tagIds) &&
    setsEqual(a.removedTagIds, b.removedTagIds) &&
    usageEquals(a.usage, b.usage) &&
    serializeFieldUpdatedAt(a) === serializeFieldUpdatedAt(b) &&
    serializeTagUpdatedAt(a) === serializeTagUpdatedAt(b)
  );
}

function tagsEqual(a: Tag, b: Tag): boolean {
  const aDescAt = Number.isFinite(a.descriptionUpdatedAt) ? a.descriptionUpdatedAt : a.updatedAt;
  const bDescAt = Number.isFinite(b.descriptionUpdatedAt) ? b.descriptionUpdatedAt : b.updatedAt;
  return (
    a.id === b.id &&
    a.label === b.label &&
    a.description === b.description &&
    a.isCollection === b.isCollection &&
    a.createdAt === b.createdAt &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    aDescAt === bDescAt &&
    (a.descriptionPrevHash ?? '') === (b.descriptionPrevHash ?? '')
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
    incoming.deletedAt !== null && Number.isFinite(incoming.deletedAt) ? incoming.deletedAt : null;

  const fieldUpdatedAt =
    incoming.fieldUpdatedAt && typeof incoming.fieldUpdatedAt === 'object'
      ? {
          ...(Number.isFinite(incoming.fieldUpdatedAt.url)
            ? { url: incoming.fieldUpdatedAt.url }
            : {}),
          ...(Number.isFinite(incoming.fieldUpdatedAt.title)
            ? { title: incoming.fieldUpdatedAt.title }
            : {}),
          ...(Number.isFinite(incoming.fieldUpdatedAt.description)
            ? { description: incoming.fieldUpdatedAt.description }
            : {}),
          ...(typeof incoming.fieldUpdatedAt.descriptionPrevHash === 'string' &&
          incoming.fieldUpdatedAt.descriptionPrevHash
            ? { descriptionPrevHash: incoming.fieldUpdatedAt.descriptionPrevHash }
            : {}),
          ...(Number.isFinite(incoming.fieldUpdatedAt.imageUrl)
            ? { imageUrl: incoming.fieldUpdatedAt.imageUrl }
            : {}),
          ...(Number.isFinite(incoming.fieldUpdatedAt.iconUrl)
            ? { iconUrl: incoming.fieldUpdatedAt.iconUrl }
            : {}),
        }
      : undefined;

  let tagUpdatedAt: Record<string, number> | undefined;
  if (incoming.tagUpdatedAt && typeof incoming.tagUpdatedAt === 'object') {
    const cleanMap: Record<string, number> = {};
    for (const [tid, ts] of Object.entries(incoming.tagUpdatedAt)) {
      if (tid.trim() && Number.isFinite(ts)) {
        cleanMap[tid.trim()] = ts;
      }
    }
    if (Object.keys(cleanMap).length > 0) {
      tagUpdatedAt = cleanMap;
    }
  }

  const sanitizedImageUrl =
    typeof incoming.imageUrl === 'string' ? normalizeUrl(incoming.imageUrl) : null;
  const sanitizedIconUrl =
    typeof incoming.iconUrl === 'string' ? normalizeUrl(incoming.iconUrl) : null;

  return {
    id: incoming.id.trim(),
    url: normalizedUrl,
    title: incoming.title?.trim() || deriveTitleFromUrl(normalizedUrl),
    description: incoming.description?.trim() ?? '',
    ...(sanitizedImageUrl ? { imageUrl: sanitizedImageUrl } : {}),
    ...(sanitizedIconUrl ? { iconUrl: sanitizedIconUrl } : {}),
    tagIds: uniqueStrings(incoming.tagIds ?? []),
    removedTagIds: uniqueStrings(incoming.removedTagIds ?? []),
    createdAt,
    updatedAt,
    deletedAt,
    usage: mergeUsageCounters({}, incoming.usage ?? {}),
    ...(typeof incoming.createdBy === 'string' && incoming.createdBy.trim()
      ? { createdBy: incoming.createdBy.trim() }
      : {}),
    ...(fieldUpdatedAt && Object.keys(fieldUpdatedAt).length > 0 ? { fieldUpdatedAt } : {}),
    ...(tagUpdatedAt ? { tagUpdatedAt } : {}),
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
    incoming.deletedAt !== null && Number.isFinite(incoming.deletedAt) ? incoming.deletedAt : null;

  return {
    id: incoming.id.trim(),
    label,
    description: incoming.description?.trim() ?? '',
    isCollection: Boolean(incoming.isCollection),
    createdAt,
    updatedAt,
    deletedAt,
    ...(Number.isFinite(incoming.descriptionUpdatedAt)
      ? { descriptionUpdatedAt: incoming.descriptionUpdatedAt }
      : {}),
    ...(typeof incoming.descriptionPrevHash === 'string' && incoming.descriptionPrevHash
      ? { descriptionPrevHash: incoming.descriptionPrevHash }
      : {}),
  };
}

function sanitizeIncomingUsageEvent(incoming: UsageEvent): UsageEvent | null {
  if (
    !incoming ||
    typeof incoming.id !== 'string' ||
    !incoming.id.trim() ||
    typeof incoming.bookmarkId !== 'string' ||
    !incoming.bookmarkId.trim() ||
    typeof incoming.deviceId !== 'string' ||
    !incoming.deviceId.trim() ||
    !Number.isFinite(incoming.usedAt)
  ) {
    return null;
  }
  return {
    id: incoming.id.trim(),
    bookmarkId: incoming.bookmarkId.trim(),
    deviceId: incoming.deviceId.trim(),
    usedAt: incoming.usedAt,
  };
}

function isFirstCanonical(
  a: { readonly id: string; readonly createdAt: number },
  b: { readonly id: string; readonly createdAt: number },
): boolean {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt;
  }
  return a.id <= b.id;
}

/**
 * Option 2 safe description merge for Personal Sync:
 * - Identical text: keep as-is.
 * - Single-device edit (fast-forward via prevHash): accept the newer edit cleanly (including explicit clears).
 * - Empty on one side (without fast-forward clear): keep the non-empty side.
 * - Substring containment (e.g. appended notes or already-merged result): keep the superset.
 * - True concurrent edits to different text: deterministically concatenate both with `---` so no note is lost.
 */
export function mergeDescriptionSafe(
  localDesc: string,
  localAt: number,
  localPrevHash: string | undefined,
  incomingDesc: string,
  incomingAt: number,
  incomingPrevHash: string | undefined,
): { description: string; updatedAt: number; prevHash?: string } {
  const a = localDesc.trim();
  const b = incomingDesc.trim();
  const maxAt = Math.max(localAt, incomingAt);

  if (a === b) {
    let prevHash: string | undefined;
    if (localAt !== incomingAt) {
      prevHash = localAt > incomingAt ? localPrevHash : incomingPrevHash;
    } else if (localPrevHash && incomingPrevHash) {
      prevHash = localPrevHash >= incomingPrevHash ? localPrevHash : incomingPrevHash;
    } else {
      prevHash = localPrevHash || incomingPrevHash;
    }
    return {
      description: a,
      updatedAt: maxAt,
      ...(prevHash ? { prevHash } : {}),
    };
  }

  // Fast-forward: incoming evolved directly from local's current text
  const incomingFastForward =
    Boolean(incomingPrevHash) && incomingPrevHash === hashText(a) && incomingAt >= localAt;
  // Fast-forward: local evolved directly from incoming's current text
  const localFastForward =
    Boolean(localPrevHash) && localPrevHash === hashText(b) && localAt >= incomingAt;
  if (incomingFastForward && localFastForward) {
    return b > a
      ? { description: b, updatedAt: incomingAt, prevHash: incomingPrevHash }
      : { description: a, updatedAt: localAt, prevHash: localPrevHash };
  }
  if (incomingFastForward) {
    return { description: b, updatedAt: incomingAt, prevHash: incomingPrevHash };
  }
  if (localFastForward) {
    return { description: a, updatedAt: localAt, prevHash: localPrevHash };
  }

  // Fill empty description from non-empty peer
  if (!a && b) {
    return {
      description: b,
      updatedAt: incomingAt,
      ...(incomingPrevHash ? { prevHash: incomingPrevHash } : {}),
    };
  }
  if (a && !b) {
    return {
      description: a,
      updatedAt: localAt,
      ...(localPrevHash ? { prevHash: localPrevHash } : {}),
    };
  }

  // Containment check (appended line or already concatenated)
  if (b.includes(a)) {
    return {
      description: b,
      updatedAt: maxAt,
      ...(incomingPrevHash ? { prevHash: incomingPrevHash } : {}),
    };
  }
  if (a.includes(b)) {
    return {
      description: a,
      updatedAt: maxAt,
      ...(localPrevHash ? { prevHash: localPrevHash } : {}),
    };
  }

  // True concurrent edits: deterministic concatenation (older first, newer second; tie-break lexicographically)
  const localFirst = localAt !== incomingAt ? localAt < incomingAt : a < b;
  const combined = localFirst ? `${a}\n\n---\n\n${b}` : `${b}\n\n---\n\n${a}`;
  return {
    description: combined,
    updatedAt: maxAt,
  };
}

function remapId(id: string, remap: ReadonlyMap<string, string>): string {
  let current = id;
  const visited = new Set<string>();
  while (remap.has(current) && !visited.has(current)) {
    visited.add(current);
    current = remap.get(current)!;
  }
  return current;
}

function remapBookmarkTagIds(
  bookmark: Bookmark,
  tagIdRemap: ReadonlyMap<string, string>,
): Bookmark {
  if (tagIdRemap.size === 0) {
    return bookmark;
  }
  const nextTagIds = uniqueStrings(bookmark.tagIds.map((id) => remapId(id, tagIdRemap)));
  const activeSet = new Set(nextTagIds);
  const nextRemoved = uniqueStrings(
    bookmark.removedTagIds.map((id) => remapId(id, tagIdRemap)).filter((id) => !activeSet.has(id)),
  );

  let nextTagUpdatedAt: Record<string, number> | undefined;
  if (bookmark.tagUpdatedAt) {
    const remapped: Record<string, number> = {};
    for (const [tid, ts] of Object.entries(bookmark.tagUpdatedAt)) {
      const target = remapId(tid, tagIdRemap);
      remapped[target] = Math.max(remapped[target] ?? 0, ts);
    }
    nextTagUpdatedAt = remapped;
  }

  return {
    ...bookmark,
    tagIds: nextTagIds,
    removedTagIds: nextRemoved,
    ...(nextTagUpdatedAt ? { tagUpdatedAt: nextTagUpdatedAt } : {}),
  };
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
 * Per-tag LWW merge for Personal Sync so independent tag additions/removals across
 * your own devices both survive and converge deterministically.
 */
function mergeBookmarkTagsPersonal(
  local: Bookmark,
  incoming: Bookmark,
  isUrlCollision: boolean,
): { tagIds: string[]; removedTagIds: string[]; tagUpdatedAt?: Record<string, number> } {
  const localActive = new Set(local.tagIds);
  const localRemoved = new Set(local.removedTagIds);
  const incomingActive = new Set(incoming.tagIds);
  const incomingRemoved = new Set(incoming.removedTagIds);

  const allTagIds = new Set<string>([
    ...local.tagIds,
    ...local.removedTagIds,
    ...incoming.tagIds,
    ...incoming.removedTagIds,
  ]);

  const nextActive: string[] = [];
  const nextRemoved: string[] = [];
  const nextTagUpdatedAt: Record<string, number> = {};

  for (const tid of allTagIds) {
    const lIn = localActive.has(tid);
    const lOut = localRemoved.has(tid);
    const iIn = incomingActive.has(tid);
    const iOut = incomingRemoved.has(tid);

    const lTs = local.tagUpdatedAt?.[tid] ?? local.updatedAt;
    const iTs = incoming.tagUpdatedAt?.[tid] ?? incoming.updatedAt;

    if (isUrlCollision) {
      // Independent URL collision: union active tags unless explicitly removed more recently
      if (lIn || iIn) {
        if (lOut && !lIn && lTs > iTs) {
          nextRemoved.push(tid);
          nextTagUpdatedAt[tid] = lTs;
        } else if (iOut && !iIn && iTs > lTs) {
          nextRemoved.push(tid);
          nextTagUpdatedAt[tid] = iTs;
        } else {
          nextActive.push(tid);
          nextTagUpdatedAt[tid] = Math.max(lIn ? lTs : 0, iIn ? iTs : 0);
        }
      } else if (lOut || iOut) {
        nextRemoved.push(tid);
        nextTagUpdatedAt[tid] = Math.max(lOut ? lTs : 0, iOut ? iTs : 0);
      }
      continue;
    }

    // Same bookmark ID: compare per-tag timestamps when both sides know about this tag
    const lHasInfo = lIn || lOut;
    const iHasInfo = iIn || iOut;

    if (lHasInfo && !iHasInfo) {
      // Only local knows this tag (added locally, or removed locally while peer never had it)
      if (lIn) {
        // Check if peer updated the whole bookmark AFTER local without having explicit tagUpdatedAt?
        // With explicit removedTagIds recorded on removal, a missing tag on peer without being in
        // incomingRemoved means peer simply never had it -> keep!
        nextActive.push(tid);
      } else {
        nextRemoved.push(tid);
      }
      nextTagUpdatedAt[tid] = lTs;
    } else if (!lHasInfo && iHasInfo) {
      if (iIn) {
        nextActive.push(tid);
      } else {
        nextRemoved.push(tid);
      }
      nextTagUpdatedAt[tid] = iTs;
    } else if (lIn && iIn) {
      nextActive.push(tid);
      nextTagUpdatedAt[tid] = Math.max(lTs, iTs);
    } else if (lOut && iOut) {
      nextRemoved.push(tid);
      nextTagUpdatedAt[tid] = Math.max(lTs, iTs);
    } else {
      // One side has it active, the other explicitly removed it: newest timestamp wins (tie -> present)
      if (lIn && iOut) {
        if (iTs > lTs) {
          nextRemoved.push(tid);
          nextTagUpdatedAt[tid] = iTs;
        } else {
          nextActive.push(tid);
          nextTagUpdatedAt[tid] = lTs;
        }
      } else {
        // lOut && iIn
        if (lTs > iTs) {
          nextRemoved.push(tid);
          nextTagUpdatedAt[tid] = lTs;
        } else {
          nextActive.push(tid);
          nextTagUpdatedAt[tid] = iTs;
        }
      }
    }
  }

  return {
    tagIds: nextActive,
    removedTagIds: nextRemoved,
    ...(Object.keys(nextTagUpdatedAt).length > 0 ? { tagUpdatedAt: nextTagUpdatedAt } : {}),
  };
}

function mergeOptionalUrlField(
  localVal: string | undefined,
  localAt: number,
  incomingVal: string | undefined,
  incomingAt: number,
  isUrlCollision: boolean,
): string | undefined {
  if (isUrlCollision) {
    if (localVal && incomingVal) {
      if (incomingAt !== localAt) {
        return incomingAt > localAt ? incomingVal : localVal;
      }
      return incomingVal > localVal ? incomingVal : localVal;
    }
    return localVal ?? incomingVal;
  }
  if (incomingAt !== localAt) {
    return incomingAt > localAt ? incomingVal : localVal;
  }
  if (localVal && incomingVal) {
    return incomingVal > localVal ? incomingVal : localVal;
  }
  return incomingVal ?? localVal;
}

function mergePersonalBookmarkPair(
  local: Bookmark,
  incoming: Bookmark,
  canonicalId: string,
  isUrlCollision: boolean,
): Bookmark {
  const localUrlAt = local.fieldUpdatedAt?.url ?? local.updatedAt;
  const incUrlAt = incoming.fieldUpdatedAt?.url ?? incoming.updatedAt;
  const urlFromIncoming =
    !isUrlCollision && (incUrlAt !== localUrlAt ? incUrlAt > localUrlAt : incoming.url > local.url);
  const url = urlFromIncoming ? incoming.url : local.url;
  const urlAt = Math.max(localUrlAt, incUrlAt);

  const localTitleAt = local.fieldUpdatedAt?.title ?? local.updatedAt;
  const incTitleAt = incoming.fieldUpdatedAt?.title ?? incoming.updatedAt;
  const titleFromIncoming =
    incTitleAt !== localTitleAt ? incTitleAt > localTitleAt : incoming.title > local.title;
  const title = titleFromIncoming ? incoming.title : local.title;
  const titleAt = Math.max(localTitleAt, incTitleAt);

  const localDescAt = local.fieldUpdatedAt?.description ?? local.updatedAt;
  const incDescAt = incoming.fieldUpdatedAt?.description ?? incoming.updatedAt;
  const mergedDesc = mergeDescriptionSafe(
    local.description,
    localDescAt,
    local.fieldUpdatedAt?.descriptionPrevHash,
    incoming.description,
    incDescAt,
    incoming.fieldUpdatedAt?.descriptionPrevHash,
  );

  const localImageAt = local.fieldUpdatedAt?.imageUrl ?? local.updatedAt;
  const incImageAt = incoming.fieldUpdatedAt?.imageUrl ?? incoming.updatedAt;
  const imageUrl = mergeOptionalUrlField(
    local.imageUrl,
    localImageAt,
    incoming.imageUrl,
    incImageAt,
    isUrlCollision,
  );
  const imageUrlAt = Math.max(localImageAt, incImageAt);

  const localIconAt = local.fieldUpdatedAt?.iconUrl ?? local.updatedAt;
  const incIconAt = incoming.fieldUpdatedAt?.iconUrl ?? incoming.updatedAt;
  const iconUrl = mergeOptionalUrlField(
    local.iconUrl,
    localIconAt,
    incoming.iconUrl,
    incIconAt,
    isUrlCollision,
  );
  const iconUrlAt = Math.max(localIconAt, incIconAt);

  const mergedTags = mergeBookmarkTagsPersonal(local, incoming, isUrlCollision);

  // Deletion LWW for same-ID records
  let deletedAt: number | null = null;
  if (!isUrlCollision) {
    if (local.deletedAt !== null && incoming.deletedAt !== null) {
      deletedAt = Math.max(local.deletedAt, incoming.deletedAt);
    } else if (local.deletedAt !== null) {
      deletedAt = local.deletedAt >= incoming.updatedAt ? local.deletedAt : null;
    } else if (incoming.deletedAt !== null) {
      deletedAt = incoming.deletedAt >= local.updatedAt ? incoming.deletedAt : null;
    }
  }

  const createdAt = Math.min(local.createdAt, incoming.createdAt);
  const updatedAt = Math.max(local.updatedAt, incoming.updatedAt, deletedAt ?? 0);
  const createdBy = isFirstCanonical(local, incoming)
    ? (local.createdBy ?? incoming.createdBy)
    : (incoming.createdBy ?? local.createdBy);

  return {
    id: canonicalId,
    url,
    title,
    description: mergedDesc.description,
    ...(imageUrl ? { imageUrl } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    tagIds: mergedTags.tagIds,
    removedTagIds: mergedTags.removedTagIds,
    createdAt,
    updatedAt,
    deletedAt,
    usage: mergeUsageCounters(local.usage, incoming.usage),
    ...(createdBy ? { createdBy } : {}),
    fieldUpdatedAt: {
      url: urlAt,
      title: titleAt,
      description: mergedDesc.updatedAt,
      ...(mergedDesc.prevHash ? { descriptionPrevHash: mergedDesc.prevHash } : {}),
      imageUrl: imageUrlAt,
      iconUrl: iconUrlAt,
    },
    ...(mergedTags.tagUpdatedAt ? { tagUpdatedAt: mergedTags.tagUpdatedAt } : {}),
  };
}

function buildEventCountsByBookmark(
  events: readonly UsageEvent[],
): Map<string, Map<string, number>> {
  const byBookmark = new Map<string, Map<string, number>>();
  for (const ev of events) {
    let devMap = byBookmark.get(ev.bookmarkId);
    if (!devMap) {
      devMap = new Map<string, number>();
      byBookmark.set(ev.bookmarkId, devMap);
    }
    devMap.set(ev.deviceId, (devMap.get(ev.deviceId) ?? 0) + 1);
  }
  return byBookmark;
}

function enrichBookmarkUsageFromEvents(
  bookmark: Bookmark,
  devCounts: ReadonlyMap<string, number> | undefined,
): Bookmark {
  if (!devCounts || devCounts.size === 0) {
    return bookmark;
  }
  let changed = false;
  const nextUsage: Record<string, number> = { ...bookmark.usage };
  for (const [devId, count] of devCounts.entries()) {
    const prev = nextUsage[devId] ?? 0;
    if (count > prev) {
      nextUsage[devId] = count;
      changed = true;
    }
  }
  return changed ? { ...bookmark, usage: nextUsage } : bookmark;
}

/**
 * Builds a strictly scoped snapshot ready to transmit over any P2P transport.
 *
 * - `personal` scope includes all bookmarks, tags, private `usageEvents`, and `personalDeviceIds`.
 * - `collection` scope includes ONLY bookmarks carrying `scope.collectionId`
 *   in `tagIds`, plus referenced Tag definitions and aggregate per-device `usage` totals
 *   (NEVER sending private `usageEvents` timestamps or `personalDeviceIds`).
 */
export function extractSyncSnapshot(
  state: LibraryStateSnapshot,
  scope: SyncScope,
  localDeviceId: string,
): SyncSnapshot {
  const eventCounts = buildEventCountsByBookmark(state.usageEvents ?? []);

  if (scope.kind === 'personal') {
    const personalDeviceIds = uniqueStrings([
      ...(localDeviceId ? [localDeviceId] : []),
      ...(state.personalDeviceIds ?? []),
    ]);
    return {
      version: 2,
      scope: { kind: 'personal' },
      senderDeviceId: localDeviceId,
      sentAt: Date.now(),
      bookmarks: state.bookmarks.map((bm) =>
        enrichBookmarkUsageFromEvents(bm, eventCounts.get(bm.id)),
      ),
      tags: [...state.tags],
      usageEvents: [...(state.usageEvents ?? [])],
      personalDeviceIds,
    };
  }

  const matchingBookmarks = state.bookmarks
    .filter((bookmark) => bookmark.tagIds.includes(scope.collectionId))
    .map((bm) => enrichBookmarkUsageFromEvents(bm, eventCounts.get(bm.id)));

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
 * - `personal`: deterministic dedup (lowercase tag label + normalized URL), per-field LWW,
 *   safe concurrent description merge (Option 2), private `usageEvents` union, and `personalDeviceIds` union.
 * - `collection`: equal-peer sync scoped strictly to bookmarks carrying `scope.collectionId`;
 *   matches existing bookmarks by ID or normalized URL (keeping local URL/title/deleted state,
 *   filling description only when local is empty), matches tags by ID or lowercase label
 *   (preserving local label casing and `isCollection`, filling tag description only when empty,
 *   never removing tags), and merges aggregate `usage` counters without sharing personal event logs.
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
  const eventMap = new Map((localState.usageEvents ?? []).map((e) => [e.id, e]));
  const initialPersonalIds = uniqueStrings(localState.personalDeviceIds ?? []);

  const changedBookmarks = new Map<string, Bookmark>();
  const changedTags = new Map<string, Tag>();
  const changedUsageEvents = new Map<string, UsageEvent>();

  let bookmarksAdded = 0;
  let bookmarksUpdated = 0;
  let bookmarksDeleted = 0;
  let tagsAdded = 0;
  let tagsUpdated = 0;
  let tagsDeleted = 0;
  let rejectedCount = 0;

  if (scope.kind === 'personal') {
    const nextPersonalDeviceIds = uniqueStrings([
      ...initialPersonalIds,
      ...(incoming.personalDeviceIds ?? []),
      ...(incoming.senderDeviceId ? [incoming.senderDeviceId] : []),
    ]);
    const personalDeviceIdsChanged = !setsEqual(initialPersonalIds, nextPersonalDeviceIds);

    // 1. Merge tags with deterministic lowercase-label deduplication
    const activeLocalTagByKey = new Map<string, Tag>();
    for (const tag of tagMap.values()) {
      if (tag.deletedAt === null) {
        const key = normalizeTagLookupKey(tag.label);
        const existing = activeLocalTagByKey.get(key);
        if (!existing || isFirstCanonical(tag, existing)) {
          activeLocalTagByKey.set(key, tag);
        }
      }
    }

    const tagIdRemap = new Map<string, string>();

    for (const rawTag of incoming.tags ?? []) {
      const clean = sanitizeIncomingTag(rawTag);
      if (!clean) {
        rejectedCount++;
        continue;
      }

      const localById = tagMap.get(clean.id);
      if (localById) {
        const incomingWinsMeta =
          clean.updatedAt !== localById.updatedAt
            ? clean.updatedAt > localById.updatedAt
            : `${clean.label}|${clean.isCollection}` >
              `${localById.label}|${localById.isCollection}`;

        let deletedAt: number | null = null;
        if (localById.deletedAt !== null && clean.deletedAt !== null) {
          deletedAt = Math.max(localById.deletedAt, clean.deletedAt);
        } else if (localById.deletedAt !== null) {
          deletedAt = localById.deletedAt >= clean.updatedAt ? localById.deletedAt : null;
        } else if (clean.deletedAt !== null) {
          deletedAt = clean.deletedAt >= localById.updatedAt ? clean.deletedAt : null;
        }

        const mergedDesc = mergeDescriptionSafe(
          localById.description,
          localById.descriptionUpdatedAt ?? localById.updatedAt,
          localById.descriptionPrevHash,
          clean.description,
          clean.descriptionUpdatedAt ?? clean.updatedAt,
          clean.descriptionPrevHash,
        );

        const mergedTag: Tag = {
          id: localById.id,
          label: incomingWinsMeta ? clean.label : localById.label,
          description: mergedDesc.description,
          isCollection: incomingWinsMeta ? clean.isCollection : localById.isCollection,
          createdAt: Math.min(localById.createdAt, clean.createdAt),
          updatedAt: Math.max(localById.updatedAt, clean.updatedAt, deletedAt ?? 0),
          deletedAt,
          descriptionUpdatedAt: mergedDesc.updatedAt,
          ...(mergedDesc.prevHash ? { descriptionPrevHash: mergedDesc.prevHash } : {}),
        };

        if (!tagsEqual(localById, mergedTag)) {
          tagMap.set(mergedTag.id, mergedTag);
          changedTags.set(mergedTag.id, mergedTag);
          if (localById.deletedAt === null && mergedTag.deletedAt !== null) {
            tagsDeleted++;
          } else {
            tagsUpdated++;
          }
          if (mergedTag.deletedAt === null) {
            activeLocalTagByKey.set(normalizeTagLookupKey(mergedTag.label), mergedTag);
          }
        }
        continue;
      }

      // Not matched by ID — check active tags by lowercase label
      const key = normalizeTagLookupKey(clean.label);
      const localByKey = clean.deletedAt === null ? activeLocalTagByKey.get(key) : undefined;

      if (localByKey) {
        const localIsCanonical = isFirstCanonical(localByKey, clean);
        const winner = localIsCanonical ? localByKey : clean;
        const loser = localIsCanonical ? clean : localByKey;
        tagIdRemap.set(loser.id, winner.id);

        const mergedDesc = mergeDescriptionSafe(
          localByKey.description,
          localByKey.descriptionUpdatedAt ?? localByKey.updatedAt,
          localByKey.descriptionPrevHash,
          clean.description,
          clean.descriptionUpdatedAt ?? clean.updatedAt,
          clean.descriptionPrevHash,
        );

        const canonicalTag: Tag = {
          id: winner.id,
          label: winner.label,
          description: mergedDesc.description,
          isCollection: winner.isCollection,
          createdAt: Math.min(localByKey.createdAt, clean.createdAt),
          updatedAt: Math.max(localByKey.updatedAt, clean.updatedAt),
          deletedAt: null,
          descriptionUpdatedAt: mergedDesc.updatedAt,
          ...(mergedDesc.prevHash ? { descriptionPrevHash: mergedDesc.prevHash } : {}),
        };

        const tombstoneTime = Math.max(canonicalTag.updatedAt, loser.updatedAt);
        const tombstonedLoser: Tag = {
          ...loser,
          deletedAt: tombstoneTime,
          updatedAt: tombstoneTime,
        };

        const prevWinner = tagMap.get(canonicalTag.id);
        tagMap.set(canonicalTag.id, canonicalTag);
        if (!prevWinner || !tagsEqual(prevWinner, canonicalTag)) {
          changedTags.set(canonicalTag.id, canonicalTag);
          if (!prevWinner) {
            tagsAdded++;
          } else {
            tagsUpdated++;
          }
        }

        const prevLoser = tagMap.get(tombstonedLoser.id);
        tagMap.set(tombstonedLoser.id, tombstonedLoser);
        if (!prevLoser || !tagsEqual(prevLoser, tombstonedLoser)) {
          changedTags.set(tombstonedLoser.id, tombstonedLoser);
        }

        activeLocalTagByKey.set(key, canonicalTag);
        continue;
      }

      // Brand new tag
      tagMap.set(clean.id, clean);
      changedTags.set(clean.id, clean);
      if (clean.deletedAt === null) {
        tagsAdded++;
        activeLocalTagByKey.set(key, clean);
      }
    }

    // Remap any local bookmarks referencing a superseded duplicate tag ID
    if (tagIdRemap.size > 0) {
      for (const [bmId, bm] of bookmarkMap.entries()) {
        const remapped = remapBookmarkTagIds(bm, tagIdRemap);
        if (!bookmarksEqual(bm, remapped)) {
          bookmarkMap.set(bmId, remapped);
          changedBookmarks.set(bmId, remapped);
        }
      }
    }

    // 2. Merge bookmarks with deterministic normalized-URL deduplication + per-field LWW
    const localBookmarkByUrl = new Map<string, Bookmark>();
    for (const bm of bookmarkMap.values()) {
      const urlKey = normalizeUrl(bm.url) ?? bm.url;
      const existing = localBookmarkByUrl.get(urlKey);
      if (!existing) {
        localBookmarkByUrl.set(urlKey, bm);
      } else if (existing.deletedAt !== null && bm.deletedAt === null) {
        localBookmarkByUrl.set(urlKey, bm);
      } else if (
        (existing.deletedAt === null) === (bm.deletedAt === null) &&
        isFirstCanonical(bm, existing)
      ) {
        localBookmarkByUrl.set(urlKey, bm);
      }
    }

    const bookmarkIdRemap = new Map<string, string>();

    for (const rawBookmark of incoming.bookmarks ?? []) {
      const sanitized = sanitizeIncomingBookmark(rawBookmark);
      if (!sanitized) {
        rejectedCount++;
        continue;
      }
      const clean = remapBookmarkTagIds(sanitized, tagIdRemap);

      const localById = bookmarkMap.get(clean.id);
      if (localById) {
        const merged = mergePersonalBookmarkPair(localById, clean, localById.id, false);
        if (!bookmarksEqual(localById, merged)) {
          bookmarkMap.set(merged.id, merged);
          changedBookmarks.set(merged.id, merged);
          if (localById.deletedAt === null && merged.deletedAt !== null) {
            bookmarksDeleted++;
          } else {
            bookmarksUpdated++;
          }
          localBookmarkByUrl.set(normalizeUrl(merged.url) ?? merged.url, merged);
        }
        continue;
      }

      const urlKey = clean.url;
      const localByUrl = localBookmarkByUrl.get(urlKey);

      if (localByUrl) {
        if (localByUrl.deletedAt !== null) {
          // URL was deleted locally — keep deleted (tombstone incoming ID too if active so it stays deleted)
          if (clean.deletedAt === null) {
            bookmarkIdRemap.set(clean.id, localByUrl.id);
            const tombstoned: Bookmark = {
              ...clean,
              deletedAt: Math.max(localByUrl.deletedAt, clean.updatedAt),
              updatedAt: Math.max(localByUrl.deletedAt, clean.updatedAt),
            };
            bookmarkMap.set(tombstoned.id, tombstoned);
            changedBookmarks.set(tombstoned.id, tombstoned);
          } else {
            bookmarkMap.set(clean.id, clean);
            changedBookmarks.set(clean.id, clean);
          }
          continue;
        }

        if (clean.deletedAt !== null) {
          // Incoming is already a tombstone for a different ID; store tombstone without touching active local
          bookmarkMap.set(clean.id, clean);
          changedBookmarks.set(clean.id, clean);
          continue;
        }

        // Both active with different IDs for the exact same normalized URL -> deterministic canonical merge
        const localIsCanonical = isFirstCanonical(localByUrl, clean);
        const winner = localIsCanonical ? localByUrl : clean;
        const loser = localIsCanonical ? clean : localByUrl;
        bookmarkIdRemap.set(loser.id, winner.id);

        const canonicalBm = mergePersonalBookmarkPair(localByUrl, clean, winner.id, true);
        const tombstoneTime = Math.max(canonicalBm.updatedAt, loser.updatedAt);
        const tombstonedLoser: Bookmark = {
          ...loser,
          deletedAt: tombstoneTime,
          updatedAt: tombstoneTime,
          usage: {},
        };

        const prevWinner = bookmarkMap.get(canonicalBm.id);
        bookmarkMap.set(canonicalBm.id, canonicalBm);
        if (!prevWinner || !bookmarksEqual(prevWinner, canonicalBm)) {
          changedBookmarks.set(canonicalBm.id, canonicalBm);
          if (!prevWinner) {
            bookmarksAdded++;
          } else {
            bookmarksUpdated++;
          }
        }

        const prevLoser = bookmarkMap.get(tombstonedLoser.id);
        bookmarkMap.set(tombstonedLoser.id, tombstonedLoser);
        if (!prevLoser || !bookmarksEqual(prevLoser, tombstonedLoser)) {
          changedBookmarks.set(tombstonedLoser.id, tombstonedLoser);
        }

        localBookmarkByUrl.set(urlKey, canonicalBm);
        continue;
      }

      // Brand new bookmark
      bookmarkMap.set(clean.id, clean);
      changedBookmarks.set(clean.id, clean);
      localBookmarkByUrl.set(urlKey, clean);
      if (clean.deletedAt === null) {
        bookmarksAdded++;
      }
    }

    // 3. Merge private usageEvents (set union by event.id, rewriting remapped bookmarkIds)
    if (bookmarkIdRemap.size > 0) {
      for (const [evId, ev] of eventMap.entries()) {
        const mappedBmId = remapId(ev.bookmarkId, bookmarkIdRemap);
        if (mappedBmId !== ev.bookmarkId) {
          const updatedEv: UsageEvent = { ...ev, bookmarkId: mappedBmId };
          eventMap.set(evId, updatedEv);
          changedUsageEvents.set(evId, updatedEv);
        }
      }
    }

    for (const rawEv of incoming.usageEvents ?? []) {
      const cleanEv = sanitizeIncomingUsageEvent(rawEv);
      if (!cleanEv) {
        continue;
      }
      const mappedBmId = remapId(cleanEv.bookmarkId, bookmarkIdRemap);
      const normalizedEv: UsageEvent =
        mappedBmId === cleanEv.bookmarkId ? cleanEv : { ...cleanEv, bookmarkId: mappedBmId };
      const existingEv = eventMap.get(normalizedEv.id);
      if (!existingEv || existingEv.bookmarkId !== normalizedEv.bookmarkId) {
        eventMap.set(normalizedEv.id, normalizedEv);
        changedUsageEvents.set(normalizedEv.id, normalizedEv);
      }
    }

    // Keep aggregate bookmark.usage synced with usageEvents counts
    const allEvents = Array.from(eventMap.values());
    const eventCounts = buildEventCountsByBookmark(allEvents);
    for (const [bmId, bm] of bookmarkMap.entries()) {
      const enriched = enrichBookmarkUsageFromEvents(bm, eventCounts.get(bmId));
      if (!bookmarksEqual(bm, enriched)) {
        bookmarkMap.set(bmId, enriched);
        changedBookmarks.set(bmId, enriched);
      }
    }

    return {
      bookmarks: Array.from(bookmarkMap.values()),
      tags: Array.from(tagMap.values()),
      usageEvents: allEvents,
      personalDeviceIds: nextPersonalDeviceIds,
      changedBookmarks: Array.from(changedBookmarks.values()),
      changedTags: Array.from(changedTags.values()),
      changedUsageEvents: Array.from(changedUsageEvents.values()),
      personalDeviceIdsChanged,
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
  // Rules:
  // - Match tags by ID or lowercase label; preserve local casing & isCollection (never promote);
  //   only fill tag description when local description is empty; never remove tags.
  // - Match bookmarks by ID or normalized URL; if URL already exists locally (active), keep local
  //   id/url/title, fill description only when empty, add tags add-only (respecting removedTagIds);
  //   if locally deleted, keep deleted; never sync personal usageEvents (only aggregate usage counts).
  const collectionId = scope.collectionId;
  const activeLocalTagByKey = new Map<string, Tag>();
  for (const tag of tagMap.values()) {
    if (tag.deletedAt === null) {
      const key = normalizeTagLookupKey(tag.label);
      if (!activeLocalTagByKey.has(key)) {
        activeLocalTagByKey.set(key, tag);
      }
    }
  }

  const tagIdRemap = new Map<string, string>();
  const incomingTagCandidates = new Map<string, Tag>();
  const existingTagDescEnrichments = new Map<string, Tag>();

  for (const rawTag of incoming.tags ?? []) {
    const clean = sanitizeIncomingTag(rawTag);
    if (!clean) {
      continue;
    }

    const localById = tagMap.get(clean.id);
    const activeById = localById && localById.deletedAt === null ? localById : undefined;
    const key = normalizeTagLookupKey(clean.label);
    const matchedLocal = activeById ?? activeLocalTagByKey.get(key);

    if (matchedLocal) {
      tagIdRemap.set(clean.id, matchedLocal.id);
      // Only fill tag description when local has none; preserve label casing & isCollection (no promote)
      if (!matchedLocal.description && clean.description) {
        const enriched: Tag = {
          ...matchedLocal,
          description: clean.description,
          updatedAt: Math.max(matchedLocal.updatedAt, clean.updatedAt),
        };
        existingTagDescEnrichments.set(matchedLocal.id, enriched);
      }
    } else {
      tagIdRemap.set(clean.id, clean.id);
      incomingTagCandidates.set(clean.id, {
        ...clean,
        isCollection: clean.id === collectionId,
        deletedAt: null,
      });
    }
  }

  // Resolve the shared collection tag itself if advertised via scope metadata
  let mappedCollectionId = remapId(collectionId, tagIdRemap);
  if (
    !tagMap.has(mappedCollectionId) &&
    !incomingTagCandidates.has(mappedCollectionId) &&
    scope.collectionLabel
  ) {
    const scopeKey = normalizeTagLookupKey(scope.collectionLabel);
    const matchedLocal = activeLocalTagByKey.get(scopeKey);
    if (matchedLocal) {
      tagIdRemap.set(collectionId, matchedLocal.id);
      mappedCollectionId = matchedLocal.id;
      if (!matchedLocal.description && scope.collectionDescription?.trim()) {
        existingTagDescEnrichments.set(matchedLocal.id, {
          ...matchedLocal,
          description: scope.collectionDescription.trim(),
          updatedAt: Date.now(),
        });
      }
    } else {
      const now = Date.now();
      incomingTagCandidates.set(collectionId, {
        id: collectionId,
        label: normalizeTagLabel(scope.collectionLabel) || 'Shared Collection',
        description: scope.collectionDescription?.trim() ?? '',
        isCollection: true,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
    }
  }

  const localBookmarkByUrl = new Map<string, Bookmark>();
  for (const bm of bookmarkMap.values()) {
    const urlKey = normalizeUrl(bm.url) ?? bm.url;
    const existing = localBookmarkByUrl.get(urlKey);
    if (!existing || (existing.deletedAt !== null && bm.deletedAt === null)) {
      localBookmarkByUrl.set(urlKey, bm);
    }
  }

  const acceptedTagIds = new Set<string>([mappedCollectionId]);

  for (const rawBookmark of incoming.bookmarks ?? []) {
    const clean = sanitizeIncomingBookmark(rawBookmark);
    if (!clean || !clean.tagIds.includes(collectionId)) {
      rejectedCount++;
      continue;
    }

    const remappedTagIds = uniqueStrings(clean.tagIds.map((tid) => remapId(tid, tagIdRemap)));
    const localById = bookmarkMap.get(clean.id);
    const localByUrl = localBookmarkByUrl.get(clean.url);

    // 1. If a bookmark with this exact normalized URL already exists locally:
    if (localByUrl) {
      if (localByUrl.deletedAt !== null) {
        // Stay deleted locally — never resurrect
        continue;
      }

      // Same shared bookmark ID deleted by peer -> allow opt-in Removed review item
      if (localById && localById.id === localByUrl.id && clean.deletedAt !== null) {
        if (clean.updatedAt >= localByUrl.updatedAt) {
          const tombstoned: Bookmark = {
            ...localByUrl,
            deletedAt: clean.deletedAt,
            updatedAt: clean.updatedAt,
            usage: mergeUsageCounters(localByUrl.usage, clean.usage),
          };
          if (!bookmarksEqual(localByUrl, tombstoned)) {
            bookmarkMap.set(tombstoned.id, tombstoned);
            changedBookmarks.set(tombstoned.id, tombstoned);
            bookmarksDeleted++;
          }
        }
        continue;
      }

      // Active URL already exists locally: keep local id/url/title, fill description ONLY if empty,
      // add tags add-only (respecting removedTagIds), merge aggregate usage counters.
      if (clean.deletedAt !== null) {
        continue;
      }

      const nextDescription = localByUrl.description || clean.description;
      const nextImageUrl = localByUrl.imageUrl || clean.imageUrl;
      const nextIconUrl = localByUrl.iconUrl || clean.iconUrl;
      const mergedTagIds = mergeBookmarkTagsAddOnly(localByUrl, remappedTagIds);
      const mergedUsage = mergeUsageCounters(localByUrl.usage, clean.usage);
      const contentChanged =
        nextDescription !== localByUrl.description ||
        (nextImageUrl ?? '') !== (localByUrl.imageUrl ?? '') ||
        (nextIconUrl ?? '') !== (localByUrl.iconUrl ?? '') ||
        !setsEqual(localByUrl.tagIds, mergedTagIds);
      const usageChanged = !usageEquals(localByUrl.usage, mergedUsage);

      for (const tid of mergedTagIds) {
        acceptedTagIds.add(tid);
      }

      if (contentChanged || usageChanged) {
        const merged: Bookmark = {
          ...localByUrl,
          description: nextDescription,
          ...(nextImageUrl ? { imageUrl: nextImageUrl } : {}),
          ...(nextIconUrl ? { iconUrl: nextIconUrl } : {}),
          tagIds: mergedTagIds,
          usage: mergedUsage,
          updatedAt: contentChanged
            ? Math.max(localByUrl.updatedAt, clean.updatedAt)
            : localByUrl.updatedAt,
        };
        bookmarkMap.set(merged.id, merged);
        changedBookmarks.set(merged.id, merged);
        bookmarksUpdated++;
      }
      continue;
    }

    // 2. Matched by ID (peer changed the URL to a different URL that does NOT exist locally, or deleted it)
    if (localById) {
      if (localById.deletedAt !== null) {
        continue;
      }

      if (clean.deletedAt !== null) {
        if (clean.updatedAt >= localById.updatedAt) {
          const tombstoned: Bookmark = {
            ...localById,
            deletedAt: clean.deletedAt,
            updatedAt: clean.updatedAt,
            usage: mergeUsageCounters(localById.usage, clean.usage),
          };
          bookmarkMap.set(tombstoned.id, tombstoned);
          changedBookmarks.set(tombstoned.id, tombstoned);
          bookmarksDeleted++;
        }
        continue;
      }

      const incomingWins = clean.updatedAt > localById.updatedAt;
      const mergedTagIds = mergeBookmarkTagsAddOnly(localById, remappedTagIds);
      const nextImageUrl = localById.imageUrl || clean.imageUrl;
      const nextIconUrl = localById.iconUrl || clean.iconUrl;
      const merged: Bookmark = {
        ...localById,
        url: incomingWins ? clean.url : localById.url,
        title: incomingWins ? clean.title : localById.title,
        description: localById.description || clean.description,
        ...(nextImageUrl ? { imageUrl: nextImageUrl } : {}),
        ...(nextIconUrl ? { iconUrl: nextIconUrl } : {}),
        tagIds: mergedTagIds,
        usage: mergeUsageCounters(localById.usage, clean.usage),
        updatedAt: Math.max(localById.updatedAt, clean.updatedAt),
      };
      for (const tid of merged.tagIds) {
        acceptedTagIds.add(tid);
      }
      if (!bookmarksEqual(localById, merged)) {
        bookmarkMap.set(merged.id, merged);
        changedBookmarks.set(merged.id, merged);
        bookmarksUpdated++;
      }
      continue;
    }

    // 3. Brand new bookmark (neither ID nor URL exists locally)
    if (clean.deletedAt !== null) {
      continue;
    }

    const fresh: Bookmark = {
      ...clean,
      tagIds: remappedTagIds,
      removedTagIds: [],
    };
    bookmarkMap.set(fresh.id, fresh);
    localBookmarkByUrl.set(fresh.url, fresh);
    changedBookmarks.set(fresh.id, fresh);
    for (const tid of fresh.tagIds) {
      acceptedTagIds.add(tid);
    }
    bookmarksAdded++;
  }

  // Persist accepted new tags and empty-description enrichments for existing matched tags
  for (const tid of acceptedTagIds) {
    const enrichedExisting = existingTagDescEnrichments.get(tid);
    if (enrichedExisting) {
      tagMap.set(tid, enrichedExisting);
      changedTags.set(tid, enrichedExisting);
      tagsUpdated++;
      continue;
    }
    if (tagMap.has(tid)) {
      continue;
    }
    const candidate = incomingTagCandidates.get(tid);
    if (candidate) {
      tagMap.set(candidate.id, candidate);
      changedTags.set(candidate.id, candidate);
      tagsAdded++;
    }
  }

  return {
    bookmarks: Array.from(bookmarkMap.values()),
    tags: Array.from(tagMap.values()),
    usageEvents: Array.from(eventMap.values()),
    personalDeviceIds: initialPersonalIds,
    changedBookmarks: Array.from(changedBookmarks.values()),
    changedTags: Array.from(changedTags.values()),
    changedUsageEvents: [],
    personalDeviceIdsChanged: false,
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

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serializeUsage(usage: Readonly<Record<string, number>>): string {
  return Object.entries(usage)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([devId, count]) => `${devId}=${count}`)
    .join(',');
}

function serializeFieldUpdatedAt(bm: Bookmark): string {
  const f = bm.fieldUpdatedAt;
  const urlAt = Number.isFinite(f?.url) ? f!.url! : bm.updatedAt;
  const titleAt = Number.isFinite(f?.title) ? f!.title! : bm.updatedAt;
  const descAt = Number.isFinite(f?.description) ? f!.description! : bm.updatedAt;
  const descPrevHash = f?.descriptionPrevHash ?? '';
  const imageAt = Number.isFinite(f?.imageUrl) ? f!.imageUrl! : bm.updatedAt;
  const iconAt = Number.isFinite(f?.iconUrl) ? f!.iconUrl! : bm.updatedAt;
  return `${urlAt},${titleAt},${descAt},${descPrevHash},${imageAt},${iconAt}`;
}

function serializeTagUpdatedAt(bm: Bookmark): string {
  const effective = new Map<string, number>();
  for (const tid of uniqueStrings([...bm.tagIds, ...bm.removedTagIds])) {
    const explicit = bm.tagUpdatedAt?.[tid];
    effective.set(tid, Number.isFinite(explicit) ? explicit! : bm.updatedAt);
  }
  if (bm.tagUpdatedAt) {
    for (const [rawTid, ts] of Object.entries(bm.tagUpdatedAt)) {
      const tid = rawTid.trim();
      if (tid && Number.isFinite(ts) && !effective.has(tid)) {
        effective.set(tid, ts);
      }
    }
  }
  return Array.from(effective.entries())
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([tid, ts]) => `${tid}=${ts}`)
    .join(',');
}

/**
 * Computes a short deterministic fingerprint of the local state for a given sync scope.
 */
export function computeScopeStateHash(state: LibraryStateSnapshot, scope: SyncScope): string {
  const snapshot = extractSyncSnapshot(state, scope, '');
  const parts: string[] = [];

  for (const tag of [...snapshot.tags].sort((a, b) => compareStrings(a.id, b.id))) {
    const base = `t:${tag.id}:${tag.updatedAt}:${tag.deletedAt ?? 0}:${tag.label}:${tag.description}:${tag.isCollection ? 1 : 0}`;
    if (scope.kind === 'personal') {
      const descAt = Number.isFinite(tag.descriptionUpdatedAt)
        ? tag.descriptionUpdatedAt
        : tag.updatedAt;
      parts.push(`${base}:${tag.createdAt}:${descAt}:${tag.descriptionPrevHash ?? ''}`);
    } else {
      parts.push(base);
    }
  }
  for (const bm of [...snapshot.bookmarks].sort((a, b) => compareStrings(a.id, b.id))) {
    const sortedTagIds = uniqueStrings(bm.tagIds).sort(compareStrings).join(',');
    const usageEntries = serializeUsage(bm.usage);
    const normalizedUrl = normalizeUrl(bm.url) ?? bm.url;
    const base = `b:${bm.id}:${bm.updatedAt}:${bm.deletedAt ?? 0}:${normalizedUrl}:${bm.title}:${bm.description}:${bm.imageUrl ?? ''}:${bm.iconUrl ?? ''}:${sortedTagIds}:${usageEntries}`;
    if (scope.kind === 'personal') {
      const sortedRemovedTagIds = uniqueStrings(bm.removedTagIds).sort(compareStrings).join(',');
      parts.push(
        `${base}:${bm.createdAt}:${sortedRemovedTagIds}:${serializeFieldUpdatedAt(bm)}:${serializeTagUpdatedAt(bm)}`,
      );
    } else {
      parts.push(base);
    }
  }
  if (scope.kind === 'personal') {
    for (const devId of [...(snapshot.personalDeviceIds ?? [])].sort(compareStrings)) {
      parts.push(`d:${devId}`);
    }
    const evIds = (snapshot.usageEvents ?? [])
      .map((e) => `${e.id}:${e.bookmarkId}`)
      .sort(compareStrings);
    parts.push(`e:${evIds.length}:${evIds.join(',')}`);
  }

  return hashText(parts.join('|'));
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
  const collectionTag =
    resolvedTagMap.get(scope.collectionId) ??
    (scope.collectionLabel
      ? (merged.tags.find(
          (t) =>
            t.deletedAt === null &&
            normalizeTagLookupKey(t.label) === normalizeTagLookupKey(scope.collectionLabel!),
        ) ?? null)
      : null);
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
    const mediaChanged =
      (previous.imageUrl ?? '') !== (candidate.imageUrl ?? '') ||
      (previous.iconUrl ?? '') !== (candidate.iconUrl ?? '');
    const tagsChanged = !setsEqual(previous.tagIds, candidate.tagIds);
    const deletedNow = previous.deletedAt === null && candidate.deletedAt !== null;
    const restoredNow = previous.deletedAt !== null && candidate.deletedAt === null;

    if (
      !urlChanged &&
      !titleChanged &&
      !descChanged &&
      !mediaChanged &&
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
