import { Bookmark } from './bookmark.model';
import { Collection } from './collection.model';

export interface LibraryBackup {
  readonly version: 1;
  readonly exportedAt: number;
  readonly deviceId: string;
  readonly bookmarks: readonly Bookmark[];
  readonly collections: readonly Collection[];
}
