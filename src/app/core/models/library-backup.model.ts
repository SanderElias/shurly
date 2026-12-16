import { Bookmark, UsageEvent } from './bookmark.model';
import { Tag } from './tag.model';
import { LegacyV1Bookmark, LegacyV1Collection } from '../v1-migration';

export interface LibraryBackup {
  readonly version: 2;
  readonly exportedAt: number;
  readonly deviceId: string;
  readonly bookmarks: readonly Bookmark[];
  readonly tags: readonly Tag[];
  readonly usageEvents?: readonly UsageEvent[];
  readonly personalDeviceIds?: readonly string[];
}

export interface LegacyV1LibraryBackup {
  readonly version: 1;
  readonly exportedAt: number;
  readonly deviceId: string;
  readonly bookmarks: readonly LegacyV1Bookmark[];
  readonly collections: readonly LegacyV1Collection[];
}

export type AnyLibraryBackup = LibraryBackup | LegacyV1LibraryBackup;
