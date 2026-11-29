/**
 * LocalBackend — browser.storage.local implementation.
 *
 * Used in two roles:
 *   1. Automatic fallback when SyncBackend quota is exceeded.
 *   2. Content-script cache: a copy of all snippets is always kept here
 *      so the content script can read them without making network calls.
 */

import { saveContentCache } from "./content-cache";
import type { StorageBackend } from "../types";
import type { Snippet } from "@/types";
import { captureError } from "@/lib/sentry";
import { normalizeStoredSnippet } from "../normalize";
import { localSnippetsItem, cachedSnippetsVersionItem } from "../items";

export class LocalBackend implements StorageBackend {
  async getSnippets(): Promise<Snippet[]> {
    const snippets = await localSnippetsItem.getValue();
    return snippets.map(normalizeStoredSnippet);
  }

  async saveSnippets(snippets: Snippet[]): Promise<void> {
    await localSnippetsItem.setValue(snippets);
  }

  /**
   * Write exactly these snippets, deleting nothing.
   *
   * Read-modify-write against a fresh read, so a snippet another context wrote
   * between our read and this write survives. Local storage has no
   * per-key-addressed API, so unlike the sync backend this cannot be a single
   * key write — the fresh read narrows the window rather than closing it.
   */
  async upsertSnippets(snippets: Snippet[]): Promise<void> {
    if (snippets.length === 0) return;
    const existing = await localSnippetsItem.getValue();
    const byId = new Map(existing.map((s) => [s.id, s]));
    for (const snippet of snippets) {
      byId.set(snippet.id, snippet);
    }
    await localSnippetsItem.setValue([...byId.values()]);
  }

  /** Remove exactly these snippets by id, writing nothing else. */
  async removeSnippetsById(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const drop = new Set(ids);
    const existing = await localSnippetsItem.getValue();
    await localSnippetsItem.setValue(existing.filter((s) => !drop.has(s.id)));
  }

  async clear(): Promise<void> {
    await localSnippetsItem.removeValue();
  }
}

/**
 * Write to the content-script cache.
 * Always called after every snippet write so the content script always has
 * an up-to-date list without needing to communicate with the popup.
 */
export async function publishContentCache(snippets: Snippet[]): Promise<void> {
  // Chrome broadcasts every storage.local write to every extension context,
  // so putting the whole library there makes N open tabs parse and deep-
  // compare it on every edit. The payload lives in a dedicated IndexedDB
  // database instead; only a tiny version is broadcast. DB first, then
  // version: a reader that observes the new version always observes the
  // matching data. saveContentCache rejects on failure, so the version never
  // advances without its payload.
  await saveContentCache(snippets);
  const version = await cachedSnippetsVersionItem.getValue();
  await cachedSnippetsVersionItem.setValue(version + 1);
}

/**
 * Best-effort writer for ordinary snippet writes. A cache failure must not
 * fail the user's edit, so it is logged here. Callers that need to know whether
 * the cache was actually refreshed (the Diagnostics button) use
 * publishContentCache directly and receive the rejection.
 */
export async function updateContentScriptCache(
  snippets: Snippet[]
): Promise<void> {
  try {
    await publishContentCache(snippets);
  } catch (error) {
    console.error("[Clipio] Failed to update content script cache:", error);
    captureError(error, { action: "local.updateCache" });
  }
}
