/**
 * IndexedDB-backed payload for the content-script cache.
 *
 * This is deliberately a separate database from the disaster-recovery backup:
 * the backup is user-clearable from Options and must never be the only place
 * the active content scripts get their snippets from. Keeping the payload out
 * of storage.local is the point — Chrome broadcasts every write there to
 * every open tab, which made one edit cost O(tabs × snippets). Only the small
 * version key is stored there; active tabs fetch this payload on demand.
 */

import type { Snippet } from "@/types";
import { normalizeStoredSnippet } from "../normalize";

const DB_NAME = "clipio-content-cache";
const STORE_NAME = "cache";
const CACHE_KEY = "current";
const DB_VERSION = 1;

interface CacheRecord {
  id: string;
  snippets: Snippet[];
}

/**
 * Upgrade seam. Tested directly for both the fresh-database and already-
 * upgraded paths; fake-indexeddb cannot produce the latter from a single
 * open of the same version.
 */
export function createCacheStore(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(STORE_NAME)) {
    db.createObjectStore(STORE_NAME, { keyPath: "id" });
  }
}

/** Open (and, on first use, create) the cache database. */
export function openCacheDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => createCacheStore(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Replace the cached snippet list.
 *
 * Unlike the shadow backup, failures are NOT swallowed: the version key must
 * never advance unless the matching payload is durable, or active tabs would
 * fetch an older list under a newer version.
 */
export async function saveContentCache(snippets: Snippet[]): Promise<void> {
  const db = await openCacheDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put({ id: CACHE_KEY, snippets });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    // One short-lived connection per operation: a lingering connection would
    // block database deletion and waste a handle in every extension context.
    db.close();
  }
}

/** Read the cached list, or null when no cache has been written yet. */
export async function readContentCache(): Promise<Snippet[] | null> {
  const db = await openCacheDB();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const request = tx.objectStore(STORE_NAME).get(CACHE_KEY);
      request.onsuccess = () => {
        const record = request.result as CacheRecord | undefined;
        resolve(record ? record.snippets.map(normalizeStoredSnippet) : null);
      };
      request.onerror = () => reject(request.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
