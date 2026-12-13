import { Bookmark } from './bookmark.model';

export type CollectionShareMode = 'readonly' | 'collaborative';

export interface Collection {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly shareMode: CollectionShareMode;
  readonly ownerId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deletedAt: number | null;
}

export interface CollectionDraft {
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly shareMode: CollectionShareMode;
}

/**
 * A collection matches all non-deleted bookmarks that have at least one of its tags (OR rule).
 */
export function bookmarkMatchesCollection(bookmark: Bookmark, collection: Collection): boolean {
  if (bookmark.deletedAt !== null || collection.deletedAt !== null) {
    return false;
  }
  if (collection.tags.length === 0 || bookmark.tags.length === 0) {
    return false;
  }
  const tagSet = new Set(collection.tags);
  return bookmark.tags.some((tag) => tagSet.has(tag));
}
