import { Bookmark } from './models/bookmark.model';
import { Tag, normalizeTagLabel, normalizeTagLookupKey } from './models/tag.model';

export interface LegacyV1Bookmark {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly tagIds?: readonly string[];
  readonly removedTagIds?: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
  readonly usage?: Readonly<Record<string, number>>;
  readonly createdBy?: string;
}

export interface LegacyV1Collection {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

export interface V1MigrationResult {
  readonly bookmarks: Bookmark[];
  readonly tags: Tag[];
  readonly migratedBookmarkCount: number;
  readonly migratedCollectionCount: number;
}

function createMigrationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `mig-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Idempotently converts v1 bookmarks (`tags: string[]`) and v1 collections
 * (`collections` store) into the unified v2 Tag/Bookmark model.
 *
 * - Each v1 Collection becomes a v2 Tag with `isCollection: true` and its original `id`.
 * - Each unique string tag across v1 bookmarks becomes a regular v2 Tag (`isCollection: false`).
 * - Each v1 bookmark's `tagIds` includes its regular tag IDs plus the ID of any active
 *   v1 collection whose `tags` intersected the bookmark's v1 `tags`.
 * - Already-migrated v2 bookmarks and existing v2 tags are preserved untouched.
 */
export function migrateV1Data(
  rawBookmarks: readonly (Bookmark | LegacyV1Bookmark)[],
  rawCollections: readonly LegacyV1Collection[],
  existingTags: readonly Tag[] = [],
): V1MigrationResult {
  const now = Date.now();
  const tagById = new Map<string, Tag>();
  const regularTagByKey = new Map<string, Tag>();

  for (const tag of existingTags) {
    tagById.set(tag.id, tag);
    if (!tag.isCollection && tag.deletedAt === null) {
      const key = normalizeTagLookupKey(tag.label);
      if (key && !regularTagByKey.has(key)) {
        regularTagByKey.set(key, tag);
      }
    }
  }

  // 1. Convert v1 collections into isCollection=true Tags (preserving IDs).
  const activeCollectionTagKeys: { readonly id: string; readonly keys: Set<string> }[] = [];
  let migratedCollectionCount = 0;

  for (const col of rawCollections) {
    if (!col || typeof col.id !== 'string' || !col.id.trim()) {
      continue;
    }
    const label = normalizeTagLabel(col.name ?? '');
    if (!label) {
      continue;
    }

    if (!tagById.has(col.id)) {
      const createdAt = Number.isFinite(col.createdAt) ? col.createdAt : now;
      const updatedAt = Number.isFinite(col.updatedAt) ? col.updatedAt : createdAt;
      const deletedAt =
        col.deletedAt !== null && Number.isFinite(col.deletedAt) ? col.deletedAt : null;

      tagById.set(col.id, {
        id: col.id,
        label,
        description: (col.description ?? '').trim(),
        isCollection: true,
        createdAt,
        updatedAt,
        deletedAt,
      });
      migratedCollectionCount++;
    }

    if (col.deletedAt === null && Array.isArray(col.tags) && col.tags.length > 0) {
      const keys = new Set(
        col.tags
          .map((t) => normalizeTagLookupKey(t))
          .filter((k) => k.length > 0),
      );
      if (keys.size > 0) {
        activeCollectionTagKeys.push({ id: col.id, keys });
      }
    }
  }

  // 2. Convert legacy v1 bookmarks (those carrying string `tags` without v2 `tagIds`, or with legacy `tags`).
  const migratedBookmarks: Bookmark[] = [];
  let migratedBookmarkCount = 0;

  for (const raw of rawBookmarks) {
    const legacy = raw as LegacyV1Bookmark;
    const hasLegacyTags = Array.isArray(legacy.tags);
    const hasV2TagIds = Array.isArray(legacy.tagIds);

    if (!hasLegacyTags && hasV2TagIds) {
      migratedBookmarks.push({
        ...(raw as Bookmark),
        removedTagIds: Array.isArray(legacy.removedTagIds) ? [...legacy.removedTagIds] : [],
      });
      continue;
    }

    const tagIds = new Set<string>(hasV2TagIds ? legacy.tagIds! : []);
    const bookmarkTagKeys = new Set<string>();
    const stamp = Number.isFinite(legacy.createdAt) ? legacy.createdAt : now;

    if (hasLegacyTags) {
      for (const rawLabel of legacy.tags!) {
        const label = normalizeTagLabel(String(rawLabel ?? ''));
        if (!label) {
          continue;
        }
        const key = normalizeTagLookupKey(label);
        bookmarkTagKeys.add(key);

        let tag = regularTagByKey.get(key);
        if (!tag) {
          tag = {
            id: createMigrationId(),
            label,
            description: '',
            isCollection: false,
            createdAt: stamp,
            updatedAt: stamp,
            deletedAt: null,
          };
          tagById.set(tag.id, tag);
          regularTagByKey.set(key, tag);
        }
        tagIds.add(tag.id);
      }

      // Attach any active v1 collection whose tag filter matched this bookmark (OR rule).
      if (legacy.deletedAt === null && bookmarkTagKeys.size > 0) {
        for (const col of activeCollectionTagKeys) {
          for (const key of bookmarkTagKeys) {
            if (col.keys.has(key)) {
              tagIds.add(col.id);
              break;
            }
          }
        }
      }
    }

    const v2Bookmark: Bookmark = {
      id: legacy.id,
      url: legacy.url,
      title: legacy.title,
      description: legacy.description ?? '',
      tagIds: Array.from(tagIds),
      removedTagIds: Array.isArray(legacy.removedTagIds) ? [...legacy.removedTagIds] : [],
      createdAt: stamp,
      updatedAt: Number.isFinite(legacy.updatedAt) ? legacy.updatedAt : stamp,
      deletedAt:
        legacy.deletedAt !== null && Number.isFinite(legacy.deletedAt) ? legacy.deletedAt : null,
      usage: legacy.usage ? { ...legacy.usage } : {},
      ...(typeof legacy.createdBy === 'string' && legacy.createdBy.trim()
        ? { createdBy: legacy.createdBy.trim() }
        : {}),
    };

    migratedBookmarks.push(v2Bookmark);
    migratedBookmarkCount++;
  }

  return {
    bookmarks: migratedBookmarks,
    tags: Array.from(tagById.values()),
    migratedBookmarkCount,
    migratedCollectionCount,
  };
}
