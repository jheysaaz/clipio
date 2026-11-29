/* global document, performance */
/**
 * Measures what one cachedSnippets write costs across open tabs.
 *
 * Two complementary measurements:
 *
 *  1. Timing: CDP Performance.ScriptDuration deltas from each tab's renderer
 *     around a write that changes one snippet. This includes WXT's deep
 *     dequal on the storage event and the content script's index rebuild.
 *  2. Counting: with debug logging on, count the content script's own
 *     `index:rebuild` entries per page after a write. This counts actual
 *     rebuilds, not just CPU time.
 *
 * The first tab is focused before measuring (the 'active' tab); the rest are
 * left untouched (idle tabs). Usage:
 *
 *   node scripts/bench-cache-fanout.mjs [--tabs 5] [--snippets 5000] [--rounds 5]
 *
 * Requires a built extension in .output/chrome-mv3 (pnpm build).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "@playwright/test";

const root = process.cwd();
const extensionPath = path.resolve(root, ".output/chrome-mv3");
const testPageUrl = "http://localhost:7777/test-page.html";

function arg(name, fallback) {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  return index === -1 ? fallback : Number(process.argv[index + 1]);
}

const TABS = arg("tabs", 5);
const SNIPPETS = arg("snippets", 5000);
const ROUNDS = arg("rounds", 5);

if (!fs.existsSync(extensionPath)) {
  throw new Error(
    `No extension build at ${extensionPath}. Run pnpm build first.`
  );
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function library(size) {
  return Array.from({ length: size }, (_, index) => ({
    id: `bench-${index}`,
    label: `Bench ${index}`,
    shortcut: `;b${index}`,
    content: `Body for snippet ${index}`,
    tags: ["bench"],
    usageCount: index,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    rev: 1,
    updatedBy: "bench-writer",
  }));
}

async function ensureServer() {
  try {
    const response = await fetch(testPageUrl);
    if (response.ok) return null;
  } catch {
    // Not running; start it below.
  }
  const child = spawn(process.execPath, ["e2e/helpers/serve.mjs"], {
    cwd: root,
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await delay(100);
    try {
      const response = await fetch(testPageUrl);
      if (response.ok) return child;
    } catch {
      // Keep polling.
    }
  }
  child.kill();
  throw new Error(`Test page server never came up at ${testPageUrl}`);
}

async function main() {
  const server = await ensureServer();
  const userDataDir = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "clipio-cache-bench-")
  );
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    channel: "chromium",
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      "--disable-features=VizDisplayCompositor",
      "--headless=new",
    ],
  });

  try {
    const worker =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 10_000 }));
    const extensionId = worker.url().match(/chrome-extension:\/\/([^/]+)/)?.[1];
    if (!extensionId) throw new Error("Could not find the extension id");

    const snippets = library(SNIPPETS);
    await worker.evaluate(async (items) => {
      const ext = globalThis.chrome ?? globalThis.browser;
      await ext.storage.local.set({
        storageMode: "local",
        cachedSnippets: items,
        // Enables the gated rebuild counter in the content script.
        debugMode: true,
        debugLog: [],
      });
    }, snippets);

    const pages = [];
    const sessions = new Map();
    for (let index = 0; index < TABS; index += 1) {
      const page = await context.newPage();
      await page.goto(testPageUrl);
      await page.waitForSelector('html[data-clipio-ready="true"]', {
        timeout: 15_000,
      });
      const session = await context.newCDPSession(page);
      await session.send("Performance.enable");
      pages.push(page);
      sessions.set(page, session);
    }

    // Baseline: storage set with nothing watching it (before content scripts
    // are loaded). Run once with the same payload size for comparison.
    const baselineWriter =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 10_000 }));
    const rawWriteTimes = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      rawWriteTimes.push(
        await baselineWriter.evaluate(async (next) => {
          const ext = globalThis.chrome ?? globalThis.browser;
          const started = performance.now();
          await ext.storage.local.set({ benchProbe: next });
          return performance.now() - started;
        }, snippets)
      );
    }
    console.log(
      `baseline storage.local.set (benchProbe, no watchers): ${(
        rawWriteTimes.reduce((a, b) => a + b, 0) / ROUNDS
      ).toFixed(1)}ms average`
    );

    // Small-payload baseline: what a version-only signal would cost.
    const smallWriteTimes = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      smallWriteTimes.push(
        await baselineWriter.evaluate(async (version) => {
          const ext = globalThis.chrome ?? globalThis.browser;
          const started = performance.now();
          await ext.storage.local.set({ cachedSnippetsVersion: version });
          return performance.now() - started;
        }, round + 1)
      );
    }
    console.log(
      `baseline small version-only set: ${(
        smallWriteTimes.reduce((a, b) => a + b, 0) / ROUNDS
      ).toFixed(1)}ms average`
    );
    await baselineWriter.evaluate(async () => {
      const ext = globalThis.chrome ?? globalThis.browser;
      await ext.storage.local.remove("benchProbe");
    });

    // One tab is the tab the user is actually typing in.
    await pages[0].bringToFront();
    await pages[0].locator("input").first().focus();
    await delay(500);

    async function metrics() {
      const snapshots = await Promise.all(
        pages.map(async (page) => {
          const { metrics: values } = await sessions
            .get(page)
            .send("Performance.getMetrics");
          return Object.fromEntries(
            values.map((entry) => [entry.name, entry.value])
          );
        })
      );
      return snapshots;
    }

    const rebuildCounts = () =>
      Promise.all(
        pages.map((page) =>
          page.evaluate(() =>
            Number(document.documentElement.dataset.clipioIndexRebuilds ?? "0")
          )
        )
      );

    async function writeCache(items) {
      const current =
        context.serviceWorkers()[0] ??
        (await context.waitForEvent("serviceworker", { timeout: 10_000 }));
      return current.evaluate(async () => {
        const ext = globalThis.chrome ?? globalThis.browser;
        const started = performance.now();
        // New architecture: the payload lives in IDB; only a tiny version is
        // broadcast through storage.local. Active tabs fetch on demand.
        const { cachedSnippetsVersion = 0 } = await ext.storage.local.get(
          "cachedSnippetsVersion"
        );
        await ext.storage.local.set({
          cachedSnippetsVersion: cachedSnippetsVersion + 1,
        });
        return performance.now() - started;
      }, items);
    }

    console.log(
      `benchmark: tabs=${TABS} snippets=${SNIPPETS} rounds=${ROUNDS} ` +
        "(tab 0 focused, rest idle)"
    );

    const timing = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const before = await metrics();
      const beforeRebuilds = await rebuildCounts();
      const writerMs = await writeCache();
      await delay(400);
      const after = await metrics();
      const afterRebuilds = await rebuildCounts();
      const perTabScriptMs = after.map((snapshot, index) =>
        Math.max(
          0,
          (snapshot.ScriptDuration - before[index].ScriptDuration) * 1000
        )
      );
      const rebuildDelta = afterRebuilds.map(
        (count, index) => count - beforeRebuilds[index]
      );
      timing.push({ writerMs, perTabScriptMs, rebuildDelta });
      console.log(
        `  round ${round + 1}: set=${writerMs.toFixed(1)}ms ` +
          `script(active)=${perTabScriptMs[0].toFixed(1)}ms ` +
          `script(idle)=${perTabScriptMs
            .slice(1)
            .map((ms) => ms.toFixed(1))
            .join(",")}ms ` +
          `total=${perTabScriptMs.reduce((a, b) => a + b, 0).toFixed(1)}ms ` +
          `rebuilds=${rebuildDelta.join(",")}`
      );
    }

    const averages = [
      timing.reduce((sum, run) => sum + run.writerMs, 0) / ROUNDS,
      ...Array.from(
        { length: TABS },
        (_, index) =>
          timing.reduce((sum, run) => sum + run.perTabScriptMs[index], 0) /
          ROUNDS
      ),
    ];
    console.log(
      `average: set=${averages[0].toFixed(1)}ms ` +
        `active=${averages[1].toFixed(1)}ms ` +
        `idle=${averages
          .slice(2)
          .map((ms) => ms.toFixed(1))
          .join(",")}ms ` +
        `total=${averages
          .slice(1)
          .reduce((a, b) => a + b, 0)
          .toFixed(1)}ms`
    );
    const rebuildAverages = Array.from({ length: TABS }, (_, index) =>
      (
        timing.reduce((sum, run) => sum + run.rebuildDelta[index], 0) / ROUNDS
      ).toFixed(2)
    );
    console.log(`rebuilds per write (avg): ${rebuildAverages.join(",")}`);
  } finally {
    await context.close();
    await fs.promises.rm(userDataDir, { recursive: true, force: true });
    server?.kill();
  }
}

await main();
