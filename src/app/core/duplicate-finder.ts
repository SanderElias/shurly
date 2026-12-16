import { Bookmark, normalizeUrl } from './models/bookmark.model';
import { Tag, normalizeTagLookupKey } from './models/tag.model';

export interface DuplicateTagGroup {
  readonly key: string;
  readonly tags: readonly Tag[];
}

export interface DuplicateBookmarkGroup {
  readonly url: string;
  readonly bookmarks: readonly Bookmark[];
}

/**
 * Finds groups of active tags that share the same normalized lowercase label.
 */
export function findDuplicateTagGroups(tags: readonly Tag[]): DuplicateTagGroup[] {
  const byKey = new Map<string, Tag[]>();
  for (const tag of tags) {
    if (tag.deletedAt !== null) {
      continue;
    }
    const key = normalizeTagLookupKey(tag.label);
    if (!key) {
      continue;
    }
    const list = byKey.get(key) ?? [];
    list.push(tag);
    byKey.set(key, list);
  }

  const groups: DuplicateTagGroup[] = [];
  for (const [key, list] of byKey.entries()) {
    if (list.length > 1) {
      groups.push({
        key,
        tags: [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
      });
    }
  }
  return groups.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Finds groups of active bookmarks that share the same normalized URL.
 */
export function findDuplicateBookmarkGroups(
  bookmarks: readonly Bookmark[],
): DuplicateBookmarkGroup[] {
  const byUrl = new Map<string, Bookmark[]>();
  for (const bookmark of bookmarks) {
    if (bookmark.deletedAt !== null) {
      continue;
    }
    const url = normalizeUrl(bookmark.url) ?? bookmark.url;
    const list = byUrl.get(url) ?? [];
    list.push(bookmark);
    byUrl.set(url, list);
  }

  const groups: DuplicateBookmarkGroup[] = [];
  for (const [url, list] of byUrl.entries()) {
    if (list.length > 1) {
      groups.push({
        url,
        bookmarks: [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
      });
    }
  }
  return groups.sort((a, b) => a.url.localeCompare(b.url));
}
