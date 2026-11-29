import { defineConfig } from "wxt";
import tailwindcss from "@tailwindcss/vite";
import { sentryVitePlugin } from "@sentry/vite-plugin";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

/**
 * WXT loads this config before it reads any .env files. Capture the shell value
 * first: an explicitly empty SENTRY_AUTH_TOKEN (the gate's way of disabling
 * Sentry) must stay disabled even though WXT then repopulates it from .env.
 */
const shellSentryToken = process.env.SENTRY_AUTH_TOKEN;

function sentryAuthToken(): string | undefined {
  if (shellSentryToken === "") return undefined;
  // With no shell value, .env is the intended source — resolve it lazily.
  return process.env.SENTRY_AUTH_TOKEN || undefined;
}

/** Matches the release the browser SDK reports at runtime. */
function sentryRelease(): string {
  const packageJson = JSON.parse(
    readFileSync(path.resolve(process.cwd(), "package.json"), "utf8")
  ) as { version?: string };
  return process.env.WXT_SENTRY_RELEASE || packageJson.version || "dev";
}

// https://wxt.dev/api/config.html
export default defineConfig({
  modules: ["@wxt-dev/module-react", "@wxt-dev/i18n/module"],
  srcDir: "src",
  // Source maps and the Sentry plugin are only active on build commands with a
  // token (see vite() below). Without the token, no .map files are produced so
  // WXT's printBuildSummary never tries to lstat them.
  //
  // When Sentry IS active, its writeBundle hook uploads maps and then its
  // deleteArtifacts() is a no-op (filesToDeleteAfterUpload not set). But WXT's
  // printBuildSummary still calls fs.lstat on every .map chunk entry. We touch
  // stub files in build:done so lstat succeeds, then delete them immediately
  // after via setImmediate (one event-loop turn after the Promise.all resolves).
  hooks: {
    "build:done": async (wxt, output) => {
      if (wxt.config.command !== "build" || !sentryAuthToken()) return;
      const outDir = wxt.config.outDir;
      // Collect all .map filenames from the build output
      const mapFiles = output.steps
        .flatMap((step) => step.chunks)
        .filter((chunk) => chunk.fileName.endsWith(".map"))
        .map((chunk) => path.join(outDir, chunk.fileName));
      if (mapFiles.length === 0) return;
      // Touch stub files so printBuildSummary's fs.lstat calls succeed
      await Promise.all(
        mapFiles.map((f) =>
          fs
            .mkdir(path.dirname(f), { recursive: true })
            .then(() => fs.writeFile(f, ""))
            .catch(() => {})
        )
      );
      // Schedule deletion AFTER printBuildSummary finishes. printBuildSummary
      // uses Promise.all over all files, so a single event-loop turn is enough.
      setImmediate(() => {
        Promise.all(
          mapFiles.map((f) => fs.rm(f, { force: true }).catch(() => {}))
        );
      });
    },
  },
  manifest: {
    name: "__MSG_extName__",
    description: "__MSG_extDescription__",
    default_locale: "en",
    permissions: [
      "storage",
      "clipboardWrite",
      "clipboardRead",
      "contextMenus",
      "alarms",
      "notifications",
      "tabs",
    ],
    // The snippet-preview UI is injected into regular web pages and loads
    // the logo + Inter font via chrome-extension:// URLs. Chrome blocks such
    // subresource requests from web pages unless they are declared here —
    // without this entry the preview branding logo and font never load.
    // (Found by the e2e preview-header test in e2e/content-script.spec.ts.)
    web_accessible_resources: [
      {
        resources: [
          "icon/16.png",
          "assets/InterVariable*.woff2",
          // Only fetched when the user picks OpenDyslexic, but without this
          // entry the face fails to load in the page world and the palette
          // silently falls back to the system stack.
          "assets/OpenDyslexic*.woff2",
        ],
        matches: ["http://*/*", "https://*/*"],
      },
    ],
    // Allow all extension contexts (including content scripts) to reach Sentry.
    // The DSN uses the US ingest cluster (*.ingest.us.sentry.io); keeping the
    // broader *.ingest.sentry.io as well covers EU tenants and future regions.
    host_permissions: [
      "https://*.ingest.us.sentry.io/*",
      "https://*.ingest.sentry.io/*",
      "https://api.giphy.com/*",
      "https://api.github.com/*",
    ],
    browser_specific_settings: {
      gecko: {
        id: "jhey@clipio.xyz",
        strict_min_version: "142.0",
        data_collection_permissions: {
          required: ["none"],
        },
      } as Record<string, unknown>,
    },
  },
  vite: (env) => {
    const authToken = sentryAuthToken();
    // The plugin's debug-ID injection forces Rollup to emit maps, so only
    // register it on builds with a token. WXT calls this after loading .env,
    // which is why the token is read here rather than at module scope.
    const sentryEnabled = env.command === "build" && !!authToken;

    return {
      plugins: [
        tailwindcss(),
        ...(sentryEnabled
          ? [
              sentryVitePlugin({
                org: process.env.SENTRY_ORG,
                project: process.env.SENTRY_PROJECT,
                authToken,
                release: {
                  // Runtime Sentry clients use WXT_SENTRY_RELEASE or the
                  // extension version. Uploading under "dev" would leave the
                  // shipped release without any maps.
                  name: sentryRelease(),
                },
                sourcemaps: {
                  // Do NOT use filesToDeleteAfterUpload here — Sentry's
                  // writeBundle finally{} would delete .map files before WXT's
                  // printBuildSummary finishes reading them (ENOENT crash). The
                  // build:done hook above handles deletion instead.
                },
                telemetry: false,
              }),
            ]
          : []),
      ],
      build: {
        // Only emit source maps when Sentry will upload them. With no token,
        // sourcemap: false means no .map files reach printBuildSummary at all.
        sourcemap: sentryEnabled ? "hidden" : false,
        // Slate/Plate and Radix have internal circular dependencies that break
        // when forced into manual chunks. Let Rollup split automatically —
        // it resolves init order correctly. The popup chunk (~512KB) is still
        // well within extension store limits.
        chunkSizeWarningLimit: 600,
      },
    };
  },
});
