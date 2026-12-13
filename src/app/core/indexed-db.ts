import { Service } from '@angular/core';
import { Bookmark } from './models/bookmark.model';
import { Collection } from './models/collection.model';

const DB_NAME = 'shurly-db';
const DB_VERSION = 1;
const STORE_BOOKMARKS = 'bookmarks';
const STORE_COLLECTIONS = 'collections';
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
  private readonly memoryCollections = new Map<string, Collection>();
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

  async getAllCollections(): Promise<Collection[]> {
    const db = await this.open();
    if (!db) {
      return Array.from(this.memoryCollections.values());
    }
    return this.getAll<Collection>(db, STORE_COLLECTIONS);
  }

  async putCollection(collection: Collection): Promise<void> {
    const db = await this.open();
    if (!db) {
      this.memoryCollections.set(collection.id, collection);
      return;
    }
    await this.putMany(db, STORE_COLLECTIONS, [collection]);
  }

  async putCollections(collections: readonly Collection[]): Promise<void> {
    if (collections.length === 0) {
      return;
    }
    const db = await this.open();
    if (!db) {
      for (const item of collections) {
        this.memoryCollections.set(item.id, item);
      }
      return;
    }
    await this.putMany(db, STORE_COLLECTIONS, collections);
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
          if (!db.objectStoreNames.contains(STORE_BOOKMARKS)) {
            db.createObjectStore(STORE_BOOKMARKS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_COLLECTIONS)) {
            db.createObjectStore(STORE_COLLECTIONS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: 'key' });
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
