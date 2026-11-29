import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCacheStore,
  openCacheDB,
  readContentCache,
  saveContentCache,
} from "./content-cache";
import type { Snippet } from "@/types";

function resetDatabase(): void {
  (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB =
    new IDBFactory();
}

const makeSnippet = (overrides: Partial<Snippet> = {}): Snippet => ({
  id: "s1",
  label: "One",
  shortcut: "/one",
  content: "one",
  tags: [],
  usageCount: 0,
  createdAt: "2025-01-01T00:00:00Z",
  updatedAt: "2025-01-01T00:00:00Z",
  ...overrides,
});

/**
 * Fake IndexedDB factory that answers `open` with a controlled request.
 * Used to fire the error callbacks fake-indexeddb does not let us trigger.
 */
function stubOpenRequest(request: object): void {
  vi.stubGlobal("indexedDB", {
    open: () => request,
  });
}

/** An open request that calls the assigned onerror handler next microtask. */
function failingOpenRequest(error: Error) {
  let onerror: (() => void) | null = null;
  let scheduled = false;
  return {
    result: undefined,
    error,
    set onupgradeneeded(_handler: () => void) {},
    set onsuccess(_handler: () => void) {},
    get onerror() {
      return onerror;
    },
    set onerror(handler: (() => void) | null) {
      onerror = handler;
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => onerror?.());
    },
  };
}

/** A write transaction whose error handler fires next microtask. */
function failingWriteDB(failWith: "error" | "abort") {
  let onerror: (() => void) | null = null;
  let onabort: (() => void) | null = null;
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      if (failWith === "abort") onabort?.();
      else onerror?.();
    });
  };
  const db = {
    close: vi.fn(),
    transaction: () => ({
      error: new Error(failWith),
      objectStore: () => ({ put: () => {} }),
      get onerror() {
        return onerror;
      },
      set onerror(handler: (() => void) | null) {
        onerror = handler;
        schedule();
      },
      get onabort() {
        return onabort;
      },
      set onabort(handler: (() => void) | null) {
        onabort = handler;
        schedule();
      },
      set oncomplete(_handler: () => void) {},
    }),
  };
  return db;
}

/** A read transaction whose request error handler fires next microtask. */
function failingReadDB() {
  let onerror: (() => void) | null = null;
  let scheduled = false;
  const db = {
    close: vi.fn(),
    transaction: () => ({
      objectStore: () => ({
        get: () => {
          return {
            result: undefined,
            error: new Error("read failed"),
            set onsuccess(_handler: () => void) {},
            get onerror() {
              return onerror;
            },
            set onerror(handler: (() => void) | null) {
              onerror = handler;
              if (scheduled) return;
              scheduled = true;
              queueMicrotask(() => onerror?.());
            },
          };
        },
      }),
      set onerror(_handler: () => void) {},
    }),
  };
  return db;
}

beforeEach(() => resetDatabase());
afterEach(() => {
  vi.unstubAllGlobals();
  resetDatabase();
});

describe("content cache", () => {
  it("creates the store only when upgrading a fresh database", () => {
    const createObjectStore = vi.fn();
    createCacheStore({
      objectStoreNames: { contains: () => false },
      createObjectStore,
    } as unknown as IDBDatabase);
    expect(createObjectStore).toHaveBeenCalledWith("cache", {
      keyPath: "id",
    });

    const skipCreate = vi.fn();
    createCacheStore({
      objectStoreNames: { contains: () => true },
      createObjectStore: skipCreate,
    } as unknown as IDBDatabase);
    expect(skipCreate).not.toHaveBeenCalled();
  });

  it("rejects when the open request fails", async () => {
    stubOpenRequest(failingOpenRequest(new Error("open failed")));
    await expect(openCacheDB()).rejects.toThrow("open failed");
  });

  it("rejects a write when the transaction errors or aborts", async () => {
    for (const failure of ["error", "abort"] as const) {
      stubOpenRequest({
        result: failingWriteDB(failure),
        error: new Error(failure),
        set onupgradeneeded(_handler: () => void) {},
        set onsuccess(handler: () => void) {
          queueMicrotask(handler);
        },
        set onerror(_handler: () => void) {},
      });
      await expect(saveContentCache([])).rejects.toBeDefined();
    }
  });

  it("rejects a read when the request fails", async () => {
    stubOpenRequest({
      result: failingReadDB(),
      error: new Error("read failed"),
      set onupgradeneeded(_handler: () => void) {},
      set onsuccess(handler: () => void) {
        queueMicrotask(handler);
      },
      set onerror(_handler: () => void) {},
    });
    await expect(readContentCache()).rejects.toBeDefined();
  });

  it("returns null before anything is written", async () => {
    await expect(readContentCache()).resolves.toBeNull();
  });

  it("round-trips a snippet list", async () => {
    const snippets = [
      makeSnippet(),
      makeSnippet({ id: "s2", shortcut: "/two" }),
    ];
    await saveContentCache(snippets);
    await expect(readContentCache()).resolves.toEqual(snippets);
  });

  it("replaces rather than appends on a second write", async () => {
    await saveContentCache([makeSnippet()]);
    const next = [makeSnippet({ id: "next", shortcut: "/next" })];
    await saveContentCache(next);
    await expect(readContentCache()).resolves.toEqual(next);
  });

  it("normalises legacy stored snippets on read", async () => {
    const db = await openCacheDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("cache", "readwrite");
      tx.objectStore("cache").put({
        id: "current",
        snippets: [
          {
            ...makeSnippet(),
            content: "<b>bold</b>",
            contentFormat: "html",
          },
        ],
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    const result = await readContentCache();
    expect(result?.[0].content).toContain("**bold**");
    expect(Object.keys(result?.[0] ?? {})).not.toContain("contentFormat");
  });

  it("rejects when the database cannot be opened", async () => {
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new Error("no idb");
      },
    });
    await expect(saveContentCache([])).rejects.toThrow("no idb");
    await expect(readContentCache()).rejects.toThrow("no idb");
  });
});
