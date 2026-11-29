/**
 * Custom Playwright fixtures for Clipio browser extension testing.
 *
 * Provides:
 *   - `context`       — persistent Chromium context with the extension loaded
 *   - `extensionId`   — extracted from the service worker URL
 *   - `popupPage`     — navigates to chrome-extension://{id}/popup.html
 *   - `optionsPage`   — navigates to chrome-extension://{id}/options.html
 *   - `testPage`      — a controlled page with <input>, <textarea>, contenteditable
 *   - `storageHelper` — utilities to seed/read extension storage
 */

import { waitForContentScriptReady } from "./helpers/content-script.js";
import {
  test as base,
  chromium,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import type { Snippet } from "../src/types/index.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type StorageHelper = {
  /** Seed a list of snippets into both sync (per-key) and local cache. */
  seedSnippets: (snippets: Snippet[]) => Promise<void>;
  /**
   * Seed ONLY browser.storage.sync, leaving the content-script cache alone.
   *
   * No e2e spec calls this now: the external-sync decision it was added for is
   * asserted in `src/lib/sync-change.test.ts` (`needsCacheRefresh`). It remains
   * available for a browser test that must populate sync without extension code.
   */
  seedSyncOnly: (snippets: Snippet[]) => Promise<void>;
  /** Read all snip:* keys from sync storage. */
  readSyncSnippets: () => Promise<Snippet[]>;
  /** Read cachedSnippets from local storage. */
  readCachedSnippets: () => Promise<Snippet[]>;
  /** Clear all extension storage. */
  clearAll: () => Promise<void>;
  /** Set a specific local storage item by key. */
  setLocal: (key: string, value: unknown) => Promise<void>;
  /** Get a specific local storage item by key. */
  getLocal: (key: string) => Promise<unknown>;
};

/** `fresh` opts a test into the first-run guided tour. */
export type OnboardingState = "completed" | "fresh";

export type ClipioFixtures = {
  context: BrowserContext;
  extensionId: string;
  popupPage: Page;
  optionsPage: Page;
  testPage: Page;
  storageHelper: StorageHelper;
  onboardingState: OnboardingState;
  /** Auto fixture that seeds onboarding before any app page is opened. */
  onboardingFixture: void;
};

// ---------------------------------------------------------------------------
// Extension path
// ---------------------------------------------------------------------------

const EXTENSION_PATH = path.resolve(".output/chrome-mv3");

/** Mirrors src/storage/backends/content-cache.ts; evaluate() cannot close over imports. */
const CONTENT_CACHE_DB = "clipio-content-cache";
const CONTENT_CACHE_STORE = "cache";

// ---------------------------------------------------------------------------
// Helper: extract extension ID from service worker
// ---------------------------------------------------------------------------

async function getExtensionId(context: BrowserContext): Promise<string> {
  // Service workers for the extension appear in the context's service workers list.
  // We wait for one to register, then extract the extension ID from its URL.
  let serviceWorker = context.serviceWorkers()[0];
  if (!serviceWorker) {
    serviceWorker = await context.waitForEvent("serviceworker", {
      timeout: 10_000,
    });
  }
  const url = serviceWorker.url();
  // URL format: chrome-extension://<id>/...
  const match = url.match(/chrome-extension:\/\/([^/]+)/);
  if (!match) {
    throw new Error(`Could not extract extension ID from URL: ${url}`);
  }
  return match[1];
}

// ---------------------------------------------------------------------------
// Guided-onboarding state
// ---------------------------------------------------------------------------

/**
 * Seed the extension's own storage from the service worker, not from a popup
 * or options page: those pages start the tour on load, so using one to prepare
 * state would race with the code under test.
 */
export async function seedOnboardingState(
  context: BrowserContext,
  state: OnboardingState
): Promise<void> {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 10_000 }));

  await worker.evaluate(async (next: OnboardingState) => {
    const ext = (globalThis as any).chrome ?? (globalThis as any).browser;
    if (next === "fresh") {
      await ext.storage.local.remove("guidedOnboarding");
    } else {
      await ext.storage.local.set({
        guidedOnboarding: { status: "completed" },
      });
    }
  }, state);
}

/** Read the persisted tour progress without opening another app page. */
export async function readOnboardingState(
  context: BrowserContext
): Promise<unknown> {
  return withExtensionStorage(
    context,
    async () => {
      const ext = (globalThis as any).chrome ?? (globalThis as any).browser;
      const result = await ext.storage.local.get("guidedOnboarding");
      return result.guidedOnboarding;
    },
    undefined
  );
}

/**
 * Run storage work in the background service worker.
 *
 * The old helper opened popup.html for every single seed/read/clear call. That
 * is a page navigation, React hydration and a teardown per operation — often
 * several per test — and none of it is needed to reach `chrome.storage`. MV3
 * service workers have the same extension-origin storage permissions, so doing
 * the work there removes the pointless page churn without changing what the
 * test observes.
 */
async function withExtensionStorage<T, A>(
  context: BrowserContext,
  fn: (arg: A) => Promise<T>,
  arg: A
): Promise<T> {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 10_000 }));
  // Playwright's `Unboxed<A>` parameter type cannot express an unconstrained
  // generic here; all callers pass plain serialisable values or arrays.
  return (
    worker.evaluate as unknown as (
      pageFunction: (value: A) => Promise<T>,
      value: A
    ) => Promise<T>
  )(fn, arg);
}

// ---------------------------------------------------------------------------
// Test fixture definition
// ---------------------------------------------------------------------------

export const test = base.extend<ClipioFixtures>({
  // Existing specs assume the tour has already been seen. Specs that exercise
  // onboarding opt out with `test.use({ onboardingState: "fresh" })`.
  onboardingState: "completed",

  onboardingFixture: [
    async ({ context, onboardingState }, use) => {
      await seedOnboardingState(context, onboardingState);
      await use();
    },
    { auto: true },
  ],

  // Persistent Chromium context with the extension loaded.
  // We create a fresh context per test to guarantee isolation. A UUID, not a
  // timestamp: with parallel workers several tests can start in the same
  // millisecond, and a shared user-data dir would make them share state.
  // eslint-disable-next-line no-empty-pattern
  context: async ({}, use) => {
    const userDataDir = path.resolve(
      `test-results/.playwright-user-data/${randomUUID()}`
    );
    const ctx = await chromium.launchPersistentContext(userDataDir, {
      headless: true,
      args: [
        `--disable-extensions-except=${EXTENSION_PATH}`,
        `--load-extension=${EXTENSION_PATH}`,
        "--use-fake-ui-for-media-stream",
        "--disable-features=VizDisplayCompositor",
        // Required for clipboard tests
        "--allow-file-access-from-files",
      ],
    });

    try {
      // Grant clipboard permissions for the extension origin
      await ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
      await use(ctx);
    } finally {
      await ctx.close();
      await fs.rm(userDataDir, { recursive: true, force: true });
    }
  },

  // Extension ID extracted from the service worker URL.
  extensionId: async ({ context }, use) => {
    const id = await getExtensionId(context);
    await use(id);
  },

  // Popup page: chrome-extension://{id}/popup.html
  popupPage: async ({ context, extensionId, onboardingFixture }, use) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    // Wait for React to hydrate
    await page.waitForLoadState("domcontentloaded");
    await use(page);
    await page.close();
  },

  // Options page: chrome-extension://{id}/options.html
  optionsPage: async ({ context, extensionId, onboardingFixture }, use) => {
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/options.html`);
    await page.waitForLoadState("domcontentloaded");
    await use(page);
    await page.close();
  },

  // Controlled test page: serves test-page.html with form fields.
  // We navigate to the HTTP server (started via playwright.config.ts webServer)
  // so the content script injects correctly — Chrome does not inject content
  // scripts into file:// URLs without explicit user permission.
  testPage: async ({ context }, use) => {
    const port = process.env.E2E_SERVER_PORT ?? "7777";
    const page = await context.newPage();
    await page.goto(`http://localhost:${port}/test-page.html`);
    await page.waitForLoadState("domcontentloaded");
    // Wait for the content script to actually bind its listeners, rather than
    // guessing how long that takes. Typing before it is ready is silently
    // dropped — no keydown listener means no debounce timer means no expansion —
    // so a sleep that is too short produces a test that passes for the wrong
    // reason, and one that is too long just makes the suite slower.
    // e2e/helpers/content-script.ts documents the failure mode.
    await waitForContentScriptReady(page);
    await use(page);
    await page.close();
  },

  // Storage helper utilities
  storageHelper: async (
    { context, onboardingState, onboardingFixture },
    use
  ) => {
    const helper: StorageHelper = {
      seedSnippets: async (snippets: Snippet[]) => {
        await withExtensionStorage(
          context,
          async (input: {
            snips: Snippet[];
            dbName: string;
            storeName: string;
          }) => {
            const { snips, dbName, storeName } = input;
            // Write each snippet as snip:{id} in sync storage
            const syncEntries: Record<string, Snippet> = {};
            for (const s of snips) {
              syncEntries[`snip:${s.id}`] = s;
            }

            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            await ext.storage.sync.set(syncEntries);
            // Seed the live IDB payload, not just the legacy key: tests must
            // exercise the same read path production content scripts use.
            await new Promise<void>((resolve, reject) => {
              const request = indexedDB.open(dbName, 1);
              request.onupgradeneeded = () => {
                const db = request.result;
                if (!db.objectStoreNames.contains(storeName)) {
                  db.createObjectStore(storeName, { keyPath: "id" });
                }
              };
              request.onerror = () => reject(request.error);
              request.onsuccess = () => {
                const db = request.result;
                const tx = db.transaction(storeName, "readwrite");
                tx.objectStore(storeName).put({
                  id: "current",
                  snippets: snips,
                });
                const finish = (error?: unknown) => {
                  db.close();
                  if (error) reject(error);
                  else resolve();
                };
                tx.oncomplete = () => finish();
                tx.onerror = () => finish(tx.error);
                tx.onabort = () => finish(tx.error);
              };
            });
            const { cachedSnippetsVersion = 0 } = await ext.storage.local.get(
              "cachedSnippetsVersion"
            );
            await ext.storage.local.set({
              // Keep the legacy key for helpers that still read it, but the
              // version now signals the IDB payload above.
              cachedSnippets: snips,
              cachedSnippetsVersion: cachedSnippetsVersion + 1,
            });
          },
          {
            snips: snippets,
            dbName: CONTENT_CACHE_DB,
            storeName: CONTENT_CACHE_STORE,
          }
        );
      },

      seedSyncOnly: async (snippets: Snippet[]) => {
        await withExtensionStorage(
          context,
          async (snips: Snippet[]) => {
            const syncEntries: Record<string, Snippet> = {};
            for (const s of snips) {
              syncEntries[`snip:${s.id}`] = s;
            }
            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            // Deliberately NOT touching local:cachedSnippets — that is the
            // whole point: an external sync populates only storage.sync.
            await ext.storage.sync.set(syncEntries);
          },
          snippets
        );
      },

      readSyncSnippets: async (): Promise<Snippet[]> =>
        withExtensionStorage(
          context,
          async () => {
            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            const all = await ext.storage.sync.get(null);
            return Object.entries(all as Record<string, unknown>)
              .filter(([key]) => key.startsWith("snip:"))
              .map(([, value]) => value as Snippet);
          },
          undefined
        ),

      readCachedSnippets: async (): Promise<Snippet[]> =>
        withExtensionStorage(
          context,
          async () => {
            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            const result = await ext.storage.local.get("cachedSnippets");
            return (result.cachedSnippets as Snippet[]) ?? [];
          },
          undefined
        ),

      clearAll: async () => {
        await withExtensionStorage(
          context,
          async (dbName: string) => {
            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            await ext.storage.sync.clear();
            await ext.storage.local.clear();
            // The content cache is IDB-backed now; clearing storage.local
            // alone would leave the next test reading the previous one's
            // snippets. Production closes its connection after each read.
            await new Promise<void>((resolve, reject) => {
              const request = indexedDB.deleteDatabase(dbName);
              request.onsuccess = () => resolve();
              request.onerror = () => reject(request.error);
              request.onblocked = () =>
                reject(new Error("content cache delete blocked"));
            });
          },
          CONTENT_CACHE_DB
        );

        // The tour is not snippet state, so clearing snippet storage must not
        // put a popup that reloads next back into the first-run flow. Restore
        // whatever state this test asked for (completed by default).
        await seedOnboardingState(context, onboardingState);
      },

      setLocal: async (key: string, value: unknown) => {
        await withExtensionStorage(
          context,
          async ([k, v]: [string, unknown]) => {
            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            await ext.storage.local.set({ [k]: v });
          },
          [key, value] as [string, unknown]
        );
      },

      getLocal: async (key: string): Promise<unknown> =>
        withExtensionStorage(
          context,
          async (k: string) => {
            const ext =
              (globalThis as any).chrome ?? (globalThis as any).browser;
            const result = await ext.storage.local.get(k);
            return result[k];
          },
          key
        ),
    };

    await use(helper);
  },
});

export { expect } from "@playwright/test";
