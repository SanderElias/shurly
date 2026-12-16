import { Service } from '@angular/core';
import { Bookmark, UsageEvent } from './models/bookmark.model';
import { Tag } from './models/tag.model';
import { LegacyV1Bookmark, LegacyV1Collection, migrateV1Data } from './v1-migration';

const DB_NAME = 'shurly-db';
const DB_VERSION = 4;
const STORE_BOOKMARKS = 'bookmarks';
const STORE_TAGS = 'tags';
const STORE_LEGACY_COLLECTIONS = 'collections';
const STORE_USAGE_EVENTS = 'usage_events';
const STORE_META = 'meta';

interface MetaRecord {
  readonly key: string;
  readonly value: unknown;
}

@Service()
export class IndexedDb {
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  // In-memory fallback used when IndexedDB is unavailable (e.g. jsdom unit tests).
  private readonly memoryBookmarks = new Map<string, Bookmark>();
  private readonly memoryTags = new Map<string, Tag>();
  private readonly memoryUsageEvents = new Map<string, UsageEvent>();
  private readonly memoryMeta = new Map<string, unknown>();

  async getAllBookmarks(): Promise<Bookmark[]> {
    const db = await this.open();
    if (!db) {
      return Array.from(this.memoryBookmarks.values());
    }
    return this.getAll<Bookmark>(db, STORE_BOOKMARKS);
  }

  async putBookmark(bookmark: Bookmark): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memoryBookmarks.set(bookmark.id, bookmark);
      return;
    }
    await this.putMany(db, STORE_BOOKMARKS, [bookmark]);
  }

  async putBookmarks(bookmarks: readonly Bookmark[]): Promise<void> {
    if (bookmarks.length === 0) {
      return;
    }
    const db = await this.open();
    if (!db) {
      for (const item of bookmarks) {
        this.memoryBookmarks.set(item.id, item);
      }
      return;
    }
    await this.putMany(db, STORE_BOOKMARKS, bookmarks);
  }

  async getAllTags(): Promise<Tag[]> {
    const db = await this.open();
    if (!db) {
      return Array.from(this.memoryTags.values());
    }
    return this.getAll<Tag>(db, STORE_TAGS);
  }

  async putTag(tag: Tag): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memoryTags.set(tag.id, tag);
      return;
    }
    await this.putMany(db, STORE_TAGS, [tag]);
  }

  async putTags(tags: readonly Tag[]): Promise<void> {
    if (tags.length === 0) {
      return;
    }
    const db = await this.open();
    if (!db) {
      for (const item of tags) {
        this.memoryTags.set(item.id, item);
      }
      return;
    }
    await this.putMany(db, STORE_TAGS, tags);
  }

  async getAllUsageEvents(): Promise<UsageEvent[]> {
    const db = await this.open();
    if (!db) {
      return Array.from(this.memoryUsageEvents.values());
    }
    return this.getAll<UsageEvent>(db, STORE_USAGE_EVENTS);
  }

  async putUsageEvent(event: UsageEvent): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memoryUsageEvents.set(event.id, event);
      return;
    }
    await this.putMany(db, STORE_USAGE_EVENTS, [event]);
  }

  async putUsageEvents(events: readonly UsageEvent[]): Promise<void> {
    if (events.length === 0) {
      return;
    }
    const db = await this.open();
    if (!db) {
      for (const item of events) {
        this.memoryUsageEvents.set(item.id, item);
      }
      return;
    }
    await this.putMany(db, STORE_USAGE_EVENTS, events);
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    const db = await this.open();
    if (!db) {
      return this.memoryMeta.get(key) as T | undefined;
    }
    return new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const request = tx.objectStore(STORE_META).get(key);
      request.onsuccess = () => {
        const record = request.result as MetaRecord | undefined;
        resolve(record?.value as T | undefined);
      };
      request.onerror = () => reject(request.error);
    });
  }

  async setMeta<T>(key: string, value: T): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memoryMeta.set(key, value);
      return;
    }
    const record: MetaRecord = { key, value };
    await this.putMany(db, STORE_META, [record]);
  }

  private open(): Promise<IDBDatabase | null> {
    if (this.dbPromise) {
      return this.dbPromise;
    }

    if (typeof globalThis.indexedDB === 'undefined') {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }

    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const request = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          const tx = request.transaction;
          if (!db.objectStoreNames.contains(STORE_BOOKMARKS)) {
            db.createObjectStore(STORE_BOOKMARKS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_TAGS)) {
            db.createObjectStore(STORE_TAGS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(STORE_USAGE_EVENTS)) {
            const usageStore = db.createObjectStore(STORE_USAGE_EVENTS, { keyPath: 'id' });
            usageStore.createIndex('by_bookmarkId', 'bookmarkId', { unique: false });
          }

          if (tx && db.objectStoreNames.contains(STORE_LEGACY_COLLECTIONS)) {
            const bmReq = tx.objectStore(STORE_BOOKMARKS).getAll();
            const colReq = tx.objectStore(STORE_LEGACY_COLLECTIONS).getAll();
            const tagReq = tx.objectStore(STORE_TAGS).getAll();

            let pending = 3;
            const finishMigration = () => {
              pending--;
              if (pending !== 0) {
                return;
              }
              const migrated = migrateV1Data(
                (bmReq.result as (Bookmark | LegacyV1Bookmark)[]) ?? [],
                (colReq.result as LegacyV1Collection[]) ?? [],
                (tagReq.result as Tag[]) ?? [],
              );
              const tagStore = tx.objectStore(STORE_TAGS);
              for (const tag of migrated.tags) {
                tagStore.put(tag);
              }
              const bmStore = tx.objectStore(STORE_BOOKMARKS);
              for (const bm of migrated.bookmarks) {
                bmStore.put(bm);
              }
              db.deleteObjectStore(STORE_LEGACY_COLLECTIONS);
            };

            bmReq.onsuccess = finishMigration;
            colReq.onsuccess = finishMigration;
            tagReq.onsuccess = finishMigration;
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });

    return this.dbPromise;
  }

  private getAll<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
    return new Promise<T[]>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const request = tx.objectStore(storeName).getAll();
      request.onsuccess = () => resolve((request.result as T[]) ?? []);
      request.onerror = () => reject(request.error);
    });
  }

  private putMany<T>(db: IDBDatabase, storeName: string, items: readonly T[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const item of items) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
}
