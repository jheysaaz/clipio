import { documentHasEditable, isEditableTarget } from "@/lib/editable";
import { hasImagePlaceholder, extractImageIds } from "@/lib/media-placeholders";
import { TIMING } from "@/config/constants";
import {
  cachedSnippetsVersionItem,
  confettiEnabledItem,
  debugModeItem,
  blockedSitesItem,
  typingTimeoutItem,
  snippetPreviewEnabledItem,
  snippetPreviewPrefixItem,
  snippetPreviewShortcutItem,
  uiFontItem,
} from "@/storage/items";
import { DEFAULT_UI_FONT, type UiFont } from "@/lib/ui-font";
import { matchesShortcut, parseShortcut } from "@/lib/shortcuts";
import { debugLog as _debugLog } from "@/lib/debug";

/**
 * Content-script wrapper around debugLog that automatically appends the
 * current page's origin + pathname (no query string / hash to avoid leaking
 * sensitive data) to every detail object.
 */
function debugLog(
  event: string,
  detail: Record<string, unknown> = {}
): Promise<void> {
  const loc = window.location;
  return _debugLog("content", event, {
    page: loc.origin + loc.pathname,
    ...detail,
  });
}
import { recordSnippetInsertion } from "@/storage/usage-tracking";
import confetti from "canvas-confetti";
import { initSentry, captureError, captureMessage } from "@/lib/sentry-content";
import {
  buildShortcutIndex,
  findSnippetMatch as findSnippetMatchHelper,
  processSnippetContent as processSnippetContentHelper,
  type ContentSnippet,
  type ShortcutIndex,
} from "@/lib/content-helpers";
import {
  MESSAGE,
  MediaNotFoundError,
  isProtocolError,
  onMessageFromSelf,
  sendMessage,
} from "@/lib/protocol";
import { buildGifUrl } from "@/lib/giphy";
import {
  imageCountGained,
  insertionTextMatches,
  isImageOnlyMarkup,
  plainTextFromHtml,
} from "@/lib/insertion-verification";
import {
  fuzzyMatchSnippets,
  calculatePreviewPosition,
  detectPreviewTrigger,
  type FilteredSnippet,
  type PreviewSettings,
} from "@/lib/preview-helpers";
import { snippetPreviewUI } from "@/lib/snippet-preview-ui";
import { locateTextRange, getCaretTextOffset } from "@/lib/dom-text-range";
import { isHostnameBlocked } from "@/lib/blocked-sites";
import { hostBucket } from "@/lib/sentry-scrub";

/**
 * Blocklist matching lives in src/lib/blocked-sites.ts so it can be unit
 * tested directly — it was previously a file-local function here with zero
 * coverage, and a second copy of the normalisation logic lived inside
 * SnippetsSection.tsx.
 */

export default defineContentScript({
  matches: ["<all_urls>"],
  runAt: "document_idle",

  main() {
    // ── Sentry (content script) ───────────────────────────────────────
    // Relay transport forwards envelopes via background when host CSP blocks fetch.
    initSentry();

    // ── Always-on ping handler ────────────────────────────────────────
    // Responds to health-check pings from the options page / background.
    // This is NOT dev-only so the Developers > Content Script Health card works
    // in production.
    onMessageFromSelf(MESSAGE.CONTENT_PING, () => ({ pong: true }));

    // Save selection needs the live DOM selection, not the plain text Chrome
    // puts on the click event. Only the page can serialise it; the background
    // converts the HTML to Clipio Markdown with its DOM-free converter.
    function selectedHtml(): string {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return "";
      const holder = document.createElement("div");
      holder.appendChild(selection.getRangeAt(0).cloneContents());
      return holder.innerHTML;
    }
    onMessageFromSelf(MESSAGE.CONTENT_GET_SELECTION_HTML, () => ({
      html: selectedHtml(),
    }));

    // Dev only: test Sentry capture (message from options or keyboard shortcut)
    if ((import.meta.env.MODE as string) !== "production") {
      onMessageFromSelf(MESSAGE.SENTRY_TEST, () => {
        captureError(
          new Error("Clipio Sentry test exception (content script)")
        );
        captureMessage("Clipio Sentry test message (content script)", "info");
      });
      document.addEventListener(
        "keydown",
        (e) => {
          if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === "E") {
            e.preventDefault();
            captureError(
              new Error(
                "Clipio Sentry test exception (content script, shortcut)"
              )
            );
            captureMessage(
              "Clipio Sentry test message (content script, shortcut)",
              "info"
            );
          }
        },
        true
      );
    }

    // Use the shared ContentSnippet interface from content-helpers
    type Snippet = ContentSnippet;

    // ── Confetti (UX) ─────────────────────────────────────────────────
    // Dedicated confetti canvas that sits above all page content
    let confettiCanvas: HTMLCanvasElement | null = null;
    let confettiInstance: confetti.CreateTypes | null = null;

    function getConfettiInstance(): confetti.CreateTypes {
      if (confettiInstance && confettiCanvas?.isConnected) {
        return confettiInstance;
      }
      // (Re-)create a fixed full-viewport canvas above everything
      if (confettiCanvas?.isConnected) confettiCanvas.remove();
      confettiCanvas = document.createElement("canvas");
      confettiCanvas.style.cssText =
        "position:fixed;inset:0;width:100vw;height:100vh;z-index:314159;pointer-events:none;";
      document.documentElement.appendChild(confettiCanvas);
      confettiInstance = confetti.create(confettiCanvas, { resize: true });
      return confettiInstance;
    }

    // 🎉 Confetti effect when snippet is inserted
    function showConfetti(x: number, y: number) {
      // Convert screen coordinates to canvas coordinates (0-1 range)
      const originX = x / window.innerWidth;
      const originY = y / window.innerHeight;

      getConfettiInstance()({
        particleCount: 50,
        spread: 60,
        origin: { x: originX, y: originY },
        colors: [
          "#6366f1",
          "#8b5cf6",
          "#ec4899",
          "#f59e0b",
          "#10b981",
          "#3b82f6",
        ],
        ticks: 100,
        gravity: 1.2,
        scalar: 0.8,
        drift: 0,
      });
    }

    // Get cursor position on screen for confetti
    function getCursorScreenPosition(element: HTMLElement): {
      x: number;
      y: number;
    } {
      // For contenteditable elements, use selection API
      if (element.isContentEditable) {
        const selection = window.getSelection();
        if (selection && selection.rangeCount > 0) {
          const range = selection.getRangeAt(0);
          const rect = range.getBoundingClientRect();
          if (rect.width > 0 || rect.height > 0) {
            return { x: rect.left, y: rect.top };
          }
        }
      }

      // For input/textarea, create a mirror div to measure cursor position
      if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
        const input = element as HTMLInputElement | HTMLTextAreaElement;
        const cursorPos = input.selectionStart || 0;

        // Create a hidden mirror element
        const mirror = document.createElement("div");
        const computed = window.getComputedStyle(input);

        // Copy styles
        mirror.style.cssText = `
          position: absolute;
          visibility: hidden;
          white-space: pre-wrap;
          word-wrap: break-word;
          font-family: ${computed.fontFamily};
          font-size: ${computed.fontSize};
          font-weight: ${computed.fontWeight};
          letter-spacing: ${computed.letterSpacing};
          line-height: ${computed.lineHeight};
          padding: ${computed.padding};
          border: ${computed.border};
          box-sizing: ${computed.boxSizing};
          width: ${input.tagName === "TEXTAREA" ? computed.width : "auto"};
        `;

        // Text before cursor + marker span
        const textBeforeCursor = input.value.substring(0, cursorPos);
        mirror.textContent = textBeforeCursor;
        const marker = document.createElement("span");
        marker.textContent = "|";
        mirror.appendChild(marker);

        document.body.appendChild(mirror);

        // Get input position and marker offset
        const inputRect = input.getBoundingClientRect();
        const markerRect = marker.getBoundingClientRect();

        document.body.removeChild(mirror);

        // Calculate actual cursor position
        const x =
          inputRect.left +
          markerRect.left -
          mirror.getBoundingClientRect().left +
          input.scrollLeft;
        const y = inputRect.top + inputRect.height / 2;

        return { x: Math.min(x, inputRect.right - 10), y };
      }

      // Fallback to element center
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }

    let snippets: Snippet[] = [];
    // Version the loaded cache was read at. 0 means "not loaded yet"; a
    // loaded empty cache is 1+, because the writer increments before notifying.
    let loadedCacheVersion = 0;
    let activationPending: Promise<void> | null = null;
    let cacheRefreshPending: Promise<void> | null = null;
    // Only the benchmark enables this; no DOM write on a normal page.
    let countIndexRebuilds = false;
    let stopWatchingCacheVersion: (() => void) | null = null;
    let typingTimer: ReturnType<typeof setTimeout> | null = null;
    let TYPING_TIMEOUT: number = TIMING.TYPING_TIMEOUT; // overridable via typingTimeoutItem
    let isExtensionValid = true;
    let confettiEnabled = true; // default on; overridden from storage in initialize()
    let justExpanded = false; // guard to skip redundant input events after expansion
    let isBlocked = false; // true when current hostname is in blockedSites

    // ── Preview state ──────────────────────────────────────────────────
    const previewSettings: PreviewSettings = {
      enabled: true,
      triggerPrefix: "/",
      keyboardShortcut: "Ctrl+Shift+Space",
    };
    let lastTriggerState: {
      text: string;
      cursorPos: number;
      element: HTMLElement;
      manual?: boolean;
    } | null = null;

    // ── Shortcut lookup index ──────────────────────────────────────────
    let shortcutIndex: ShortcutIndex = { map: new Map(), lengths: [] };

    function rebuildShortcutIndex() {
      shortcutIndex = buildShortcutIndex(snippets);
      if (countIndexRebuilds) {
        const previous = Number(
          document.documentElement.dataset.clipioIndexRebuilds ?? "0"
        );
        document.documentElement.dataset.clipioIndexRebuilds = String(
          previous + 1
        );
      }
      debugLog("index:rebuild", { count: snippets.length }).catch(() => {});
    }

    /**
     * Load the cache and start watching its version. Idempotent and shared
     * between the focus handler and the first-focus check at init.
     */
    function activateCache(): Promise<void> {
      if (activationPending) return activationPending;
      // Install the watcher only once, and only for tabs that actually became
      // editable. An idle tab then has no listener at all, so the full-array
      // write (which Chrome still broadcasts to storage) is never parsed
      // there. This closure is stable for the life of the content script.
      if (!stopWatchingCacheVersion) {
        stopWatchingCacheVersion = cachedSnippetsVersionItem.watch(
          (version: number) => {
            if (!checkExtensionContext()) return;
            if (version <= loadedCacheVersion) return;
            if (!documentHasEditable(document)) return; // refresh on activation
            void refreshCache();
          }
        );
      }
      activationPending = loadSnippets().finally(() => {
        activationPending = null;
      });
      return activationPending;
    }

    /** Re-read the cache only when a version change actually reached us. */
    function refreshCache(): Promise<void> {
      if (cacheRefreshPending) return cacheRefreshPending;
      cacheRefreshPending = loadSnippets().finally(() => {
        cacheRefreshPending = null;
      });
      return cacheRefreshPending;
    }

    // Check if extension context is still valid
    function checkExtensionContext(): boolean {
      try {
        if (!browser.runtime?.id) {
          isExtensionValid = false;
          captureMessage("Extension context no longer valid", "warning");
          return false;
        }
        return true;
      } catch {
        isExtensionValid = false;
        captureMessage("Extension context invalidated", "warning");
        return false;
      }
    }

    // Load snippets from the content-script cache in browser.storage.local
    async function loadSnippets() {
      if (!checkExtensionContext()) {
        return;
      }

      try {
        // Fetch the library on demand from the background. It lives in IDB
        // rather than storage.local so idle tabs never receive the array.
        const { snippets: cached, version } = await sendMessage(
          MESSAGE.CONTENT_GET_CACHE
        );
        snippets = cached;
        loadedCacheVersion = version;
        rebuildShortcutIndex();
        // Distinct from data-clipio-ready: listeners are bound at init, but
        // the library is loaded only once an editable receives focus.
        document.documentElement.dataset.clipioCacheReady = "true";
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes("Extension context invalidated")
        ) {
          isExtensionValid = false;
          captureMessage(
            "Extension context invalidated during loadSnippets",
            "warning"
          );
        } else {
          captureError(error, { action: "loadSnippets" });
        }
      }
    }

    // Find snippet by checking the text before cursor.
    // Delegates to the shared findSnippetMatch helper from content-helpers.
    function findSnippetMatch(
      text: string,
      cursorPosition: number
    ): { snippet: Snippet; startPos: number; endPos: number } | null {
      return findSnippetMatchHelper(text, cursorPosition, shortcutIndex);
    }

    // ── Transformation (placeholders, markdown, HTML) ─────────────────
    // Read clipboard text using the extension's clipboardRead permission.
    // navigator.clipboard.readText() requires transient user-activation AND
    // the host page's Permissions-Policy to allow clipboard-read — both of
    // which are unreliable from a content script (especially after the
    // debounce timer expires). Instead we use a hidden textarea +
    // document.execCommand("paste") which is covered by the extension
    // manifest's "clipboardRead" permission and never prompts the user.
    function readClipboardText(): string {
      const textarea = document.createElement("textarea");
      textarea.style.cssText =
        "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.documentElement.appendChild(textarea);
      textarea.focus();
      document.execCommand("paste");
      const text = textarea.value;
      textarea.remove();
      return text;
    }

    // Process snippet content with dynamic placeholders.
    // Delegates to the shared processSnippetContent helper from content-helpers,
    // injecting readClipboardText as the clipboard reader dependency.
    // On clipboard read failure, substitutes "(clipboard unavailable)" and reports to Sentry.
    // When the snippet contains image placeholders, resolves blobs from the background
    // service worker (which has access to the extension-origin IndexedDB).
    async function processSnippetContent(
      content: string,
      asHtml: boolean = false
    ): Promise<{
      content: string;
      cursorOffset: number | null;
    }> {
      const safeReadClipboard = (): string => {
        try {
          return readClipboardText();
        } catch (error) {
          console.error("[Clipio] Failed to read clipboard:", error);
          captureError(error, { action: "clipboardRead" });
          return "(clipboard unavailable)";
        }
      };

      // Build a resolveMedia function if the content has {{image:...}} placeholders.
      // Blob reads are routed through the background service worker because
      // content scripts in the isolated world access the PAGE's origin IDB,
      // not the extension's origin where blobs are stored.
      let resolveMedia:
        | ((id: string) => { src: string; alt?: string | null } | null)
        | undefined;
      if (asHtml && hasImagePlaceholder(content)) {
        const uniqueIds = [...new Set(extractImageIds(content))];
        const blobMap = new Map<string, { src: string; alt?: string | null }>();
        await Promise.all(
          uniqueIds.map(async (id) => {
            try {
              const response = await sendMessage(MESSAGE.MEDIA_GET, {
                mediaId: id,
              });
              blobMap.set(id, { src: response.dataUrl, alt: response.alt });
            } catch (err) {
              // The two failures are now distinguishable, which they were not
              // when the response was `{ dataUrl: string | null }`:
              //
              //  - `MediaNotFoundError` means the snippet references media that
              //    is not in the store. That is expected after a partial import
              //    or an uninstall/reinstall cycle, and it is worth a warning
              //    breadcrumb naming the id so it can be traced.
              //  - anything else is our fault, and goes to Sentry. Previously
              //    both landed in the same `captureError` call, so a routine
              //    missing image reported as an error and a genuinely corrupt
              //    blob was indistinguishable from it in the issue tracker.
              if (isProtocolError(err, MediaNotFoundError)) {
                captureMessage(
                  "Media blob not found during content expansion",
                  "warning",
                  { mediaId: id }
                );
              } else {
                captureError(err, { action: "resolveMedia", mediaId: id });
              }
            }
          })
        );
        resolveMedia = (id: string) => blobMap.get(id) ?? null;
      }

      const resolveGif = (id: string) => buildGifUrl(id);

      const result = processSnippetContentHelper(
        content,
        asHtml,
        safeReadClipboard,
        resolveMedia,
        resolveGif
      );
      return result;
    }

    // Post-insertion verification: after a short delay, check the field still
    // contains the inserted text (host apps may revert DOM changes).
    function verifyInsertionSuccessForInput(
      element: HTMLInputElement | HTMLTextAreaElement,
      insertedText: string,
      startPos: number
    ): Promise<boolean> {
      if (!insertedText) return Promise.resolve(false);
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const actual = element.value;
            const segment = actual.substring(
              startPos,
              startPos + insertedText.length
            );
            resolve(segment === insertedText);
          });
        });
      });
    }

    // Plain text from HTML for contenteditable verification
    function verifyInsertionSuccessForContentEditable(
      element: HTMLElement,
      insertedHtml: string,
      /**
       * How many `<img>` elements the field held *before* the insertion.
       *
       * Required, not defaulted. The obvious default is `0`, and `0` is exactly
       * the value that reproduces the bug this parameter exists to fix: a field
       * already holding one image would count as a gain on every insertion, so a
       * host that reverted it would be reported as a success and
       * `reportInsertionReverted` — the only signal that a host is fighting the
       * extension — would never fire.
       *
       * `src/entrypoints/**` is excluded from coverage, so a test cannot catch a
       * call site that passes the wrong thing. Making the argument mandatory is
       * the only gate available: a third call site now fails to compile rather
       * than silently defaulting to the broken value.
       */
      imagesBeforeInsertion: number
    ): Promise<boolean> {
      // `insertionTextMatches` rather than a `textContent` vs `innerText`
      // comparison done here. `textContent` drops line breaks and `innerText`
      // produces them, so a multi-line snippet never matched, and confetti — which
      // is gated on this — never fired in a rich editor. It worked in textareas
      // because that path compares against the raw field value, and it worked for
      // single-line snippets, which is all the e2e covered.
      //
      // Extracted to src/lib/insertion-verification.ts so it is unit-tested; a
      // content script is excluded from coverage.
      // The baseline is sampled by the caller, before the mutation. A host that
      // reverts on a mutation observer does it before this call, so sampling in
      // here would record the reverted state as the baseline and every
      // image-only insertion would look like a success.
      const imagesBefore = imagesBeforeInsertion;
      if (!plainTextFromHtml(insertedHtml)) {
        // Image-only snippet: verified by whether the field *gained* an image.
        // "Does it contain one?" is not the question — a field that already held
        // a logo answers yes before anything is inserted, so a reverted
        // insertion looked like a success and `reportInsertionReverted` — the
        // only signal that a host is fighting us — never fired.
        if (isImageOnlyMarkup(insertedHtml)) {
          return new Promise((resolve) => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                resolve(
                  imageCountGained(
                    imagesBefore,
                    element.querySelectorAll("img").length
                  )
                );
              });
            });
          });
        }
        return Promise.resolve(false);
      }
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const actual = element.innerText || element.textContent || "";
            resolve(insertionTextMatches(insertedHtml, actual));
          });
        });
      });
    }

    // Rate-limit "insertion reverted" reports per host to avoid flooding Sentry
    let lastRevertReportTime = 0;
    const REVERT_REPORT_COOLDOWN_MS = 10_000;
    function reportInsertionReverted(elementType: "input" | "contenteditable") {
      const now = Date.now();
      if (now - lastRevertReportTime < REVERT_REPORT_COOLDOWN_MS) return;
      lastRevertReportTime = now;
      captureMessage("Snippet insertion reverted by host", "warning", {
        hostBucket: hostBucket(window.location.hostname),
        elementType,
      });
    }

    // Replace shortcut with snippet content in input / textarea
    async function expandSnippet(
      element: HTMLInputElement | HTMLTextAreaElement
    ) {
      if (!isExtensionValid) return;

      const cursorPosition = element.selectionStart || element.value.length;
      const match = findSnippetMatch(element.value, cursorPosition);
      if (!match) {
        debugLog("expand:no-match", {
          text: element.value.slice(-20),
          cursorPos: cursorPosition,
          elementType: element.tagName.toLowerCase(),
        }).catch(() => {});
        return;
      }

      const { snippet, startPos, endPos } = match;
      hidePreview();
      debugLog("expand:match", {
        shortcut: snippet.shortcut,
        label: snippet.label,
        elementType: element.tagName.toLowerCase(),
      }).catch(() => {});

      const t0 = Date.now();
      const { content: processedContent, cursorOffset } =
        await processSnippetContent(snippet.content, false);

      // Empty insertion (e.g. clipboard failed and snippet was only {{clipboard}})
      if (!processedContent) return;

      const textBefore = element.value.substring(0, startPos);
      const textAfter = element.value.substring(endPos);
      element.value = textBefore + processedContent + textAfter;

      // If cursor placeholder was found, position cursor there; otherwise at the end
      const newCursorPos =
        cursorOffset !== null
          ? startPos + cursorOffset
          : startPos + processedContent.length;
      element.setSelectionRange(newCursorPos, newCursorPos);

      justExpanded = true;
      element.dispatchEvent(
        new Event("input", { bubbles: true, cancelable: true })
      );
      element.dispatchEvent(
        new Event("change", { bubbles: true, cancelable: true })
      );
      // The trust boundary in registerRuntimeListeners rejects these
      // synthetic events, so nothing downstream will consume the flag any
      // more. Clear it here instead of leaving it set, otherwise it would
      // swallow the user's next genuine keystroke.
      justExpanded = false;
      element.focus();

      const insertionStuck = await verifyInsertionSuccessForInput(
        element,
        processedContent,
        startPos
      );
      debugLog("expand:done", {
        shortcut: snippet.shortcut,
        stuck: insertionStuck,
        durationMs: Date.now() - t0,
      }).catch(() => {});

      if (confettiEnabled && insertionStuck) {
        const pos = getCursorScreenPosition(element);
        showConfetti(pos.x, pos.y);
      } else if (!insertionStuck) {
        reportInsertionReverted("input");
      }

      recordSnippetInsertion(snippet.id, window.location.hostname).catch(
        (err) => {
          console.error("Failed to record snippet insertion:", err);
          captureError(err, {
            action: "recordInsertion",
            snippetId: snippet.id,
          });
        }
      );
    }

    /**
     * Password-bearing inputs are never a snippet target.
     *
     * Expanding here would drop plaintext snippet content into a credential
     * field, and — worse for the user — open the preview palette *inside* it,
     * painting snippet labels and content next to a password. The manual QA
     * harness (`e2e/helpers/manual-qa.html`) asserts this as its negative case.
     *
     * Reads the *attribute*, not `input.type`. `current-password` and
     * `new-password` are separate states in the HTML standard rather than
     * aliases of the Password state, so the IDL getter reports `"text"` for
     * them — and those are precisely the fields on sign-in and change-password
     * forms.
     */
    function isPasswordInput(target: EventTarget | null): boolean {
      if (!(target instanceof HTMLInputElement)) return false;
      const type = target.getAttribute("type");
      return (
        type === "password" ||
        type === "current-password" ||
        type === "new-password"
      );
    }

    // ── Event handlers ───────────────────────────────────────────────
    // Document-level listeners (capture) so we see all input/keydown/focusout.
    function handleInput(event: Event) {
      if (!isExtensionValid || isBlocked) return;
      if (justExpanded) {
        justExpanded = false;
        return;
      }
      const target = event.target;
      if (
        !target ||
        !(
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement
        )
      )
        return;
      if (isPasswordInput(target)) return;

      if (!target.value) {
        if (typingTimer) clearTimeout(typingTimer);
        hidePreview();
        return;
      }

      // Handle preview trigger detection
      if (previewSettings.enabled) {
        const cursorPos = target.selectionStart || 0;
        handlePreviewTriggerDetection(target, target.value, cursorPos);
      }

      if (typingTimer) clearTimeout(typingTimer);
      typingTimer = setTimeout(() => expandSnippet(target), TYPING_TIMEOUT);
    }

    // Expand snippet in contenteditable elements with HTML support
    async function expandSnippetInContentEditable(
      element: HTMLElement,
      textNode: Node,
      _range: Range,
      match: { snippet: Snippet; startPos: number; endPos: number }
    ) {
      const { snippet, startPos, endPos } = match;
      hidePreview();
      const text = textNode.textContent || "";

      debugLog("expand:match", {
        shortcut: snippet.shortcut,
        label: snippet.label,
        elementType: "contenteditable",
      }).catch(() => {});

      const t0 = Date.now();
      const { content: processedContent } = await processSnippetContent(
        snippet.content,
        true
      );

      // Allow image-only snippets through — plainTextFromHtml returns ""
      // for HTML with no text nodes (e.g. a single <img>), which would
      // incorrectly drop valid image-only snippets.
      if (!processedContent?.trim()) {
        captureMessage(
          "Contenteditable expansion skipped: empty processed content",
          "warning",
          {
            action: "expandSnippetInContentEditable",
            snippetId: snippet.id,
            shortcut: snippet.shortcut,
            hostBucket: hostBucket(window.location.hostname),
          }
        );
        debugLog("expand:skipped", {
          reason: "empty-processed-content",
          shortcut: snippet.shortcut,
          elementType: "contenteditable",
        }).catch(() => {});
        return;
      }

      const tempDiv = document.createElement("div");
      tempDiv.innerHTML = processedContent;

      // The image baseline for an image-only snippet, taken before any node moves.
      const imagesBefore = element.querySelectorAll("img").length;

      // Locate the cursor marker inside tempDiv BEFORE moving nodes into the
      // fragment — this scopes the lookup to the current insertion only and
      // prevents picking up a stale marker left by a previous expansion.
      const cursorMarker = tempDiv.querySelector(
        '[data-clipio-cursor="true"]'
      ) as HTMLElement | null;

      const textBefore = text.substring(0, startPos);
      const textAfter = text.substring(endPos);

      const fragment = document.createDocumentFragment();
      if (textBefore) fragment.appendChild(document.createTextNode(textBefore));
      while (tempDiv.firstChild) fragment.appendChild(tempDiv.firstChild);
      // Capture the last expanded node before appending textAfter. Without a
      // cursor marker there is no element to anchor the selection to, so the
      // fallback positions the caret after this node.
      const lastInsertedNode = fragment.lastChild;
      if (textAfter) fragment.appendChild(document.createTextNode(textAfter));

      const parent = textNode.parentNode;
      if (parent) parent.replaceChild(fragment, textNode);

      // Handle cursor positioning via the marker found above (now live in the DOM)
      if (cursorMarker) {
        const sel = window.getSelection();
        if (sel) {
          const cursorRange = document.createRange();
          cursorRange.setStartAfter(cursorMarker);
          cursorRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(cursorRange);
        }
        cursorMarker.remove();
      } else if (lastInsertedNode?.parentNode) {
        // No {{cursor}} marker: leave the caret at the end of the insertion,
        // before any text that already followed the trigger.
        const sel = window.getSelection();
        if (sel) {
          const cursorRange = document.createRange();
          cursorRange.setStartAfter(lastInsertedNode);
          cursorRange.collapse(true);
          sel.removeAllRanges();
          sel.addRange(cursorRange);
        }
      }

      justExpanded = true;
      element.dispatchEvent(
        new Event("input", { bubbles: true, cancelable: true })
      );
      // Rejected by the trust boundary, so clear the flag rather than letting
      // it swallow the user's next genuine keystroke. See the note in
      // expandSnippet.
      justExpanded = false;

      const insertionStuck = await verifyInsertionSuccessForContentEditable(
        element,
        processedContent,
        imagesBefore
      );
      debugLog("expand:done", {
        shortcut: snippet.shortcut,
        stuck: insertionStuck,
        durationMs: Date.now() - t0,
      }).catch(() => {});

      if (confettiEnabled && insertionStuck) {
        const pos = getCursorScreenPosition(element);
        showConfetti(pos.x, pos.y);
      } else if (!insertionStuck) {
        reportInsertionReverted("contenteditable");
      }

      recordSnippetInsertion(snippet.id, window.location.hostname).catch(
        (err) => {
          console.error("Failed to record snippet insertion:", err);
          captureError(err, {
            action: "recordInsertion",
            snippetId: snippet.id,
          });
        }
      );
    }

    // Handle keydown to expand immediately on Space or Tab
    async function handleKeyDown(event: KeyboardEvent) {
      if (!isExtensionValid || isBlocked) return;
      const target = event.target;
      if (!target || !(target instanceof HTMLElement)) return;
      const isInputOrTextarea =
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement;
      const isContentEditable = target.isContentEditable;

      if (!isInputOrTextarea && !isContentEditable) return;
      if (isPasswordInput(target)) return;
      if (event.key !== " " && event.key !== "Tab") return;

      if (typingTimer) clearTimeout(typingTimer);

      if (isInputOrTextarea) {
        const cursorPosition = target.selectionStart ?? target.value.length;
        const match = findSnippetMatch(target.value, cursorPosition);
        if (match) {
          event.preventDefault();
          expandSnippet(target);
        }
      } else if (isContentEditable) {
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;
        const range = selection.getRangeAt(0);
        const textNode = range.startContainer;
        if (textNode.nodeType === Node.TEXT_NODE) {
          const text = textNode.textContent || "";
          const match = findSnippetMatch(text, range.startOffset);
          if (match) {
            event.preventDefault();
            await expandSnippetInContentEditable(
              target,
              textNode,
              range,
              match
            );
          }
        }
      }
    }

    // Handle input events for contenteditable
    function handleContentEditableInput(event: Event) {
      if (!isExtensionValid || isBlocked) return;
      if (justExpanded) {
        justExpanded = false;
        return;
      }
      const target = event.target as HTMLElement;
      if (!target.isContentEditable) return;

      // Handle preview trigger detection
      if (previewSettings.enabled) {
        // focusOffset is node-local; use the global textContent offset so
        // trigger detection works in fields with multiple text nodes.
        const cursorPos = getCaretTextOffset(target);
        handlePreviewTriggerDetection(
          target,
          target.textContent || "",
          cursorPos
        );
      }

      if (!(target.textContent || "")) {
        if (typingTimer) clearTimeout(typingTimer);
        hidePreview();
        return;
      }

      if (typingTimer) clearTimeout(typingTimer);
      typingTimer = setTimeout(async () => {
        const selection = window.getSelection();
        if (!selection || selection.rangeCount === 0) return;
        const range = selection.getRangeAt(0);
        const textNode = range.startContainer;
        if (textNode.nodeType === Node.TEXT_NODE) {
          const text = textNode.textContent || "";
          const match = findSnippetMatch(text, range.startOffset);
          if (match) {
            await expandSnippetInContentEditable(
              target,
              textNode,
              range,
              match
            );
          }
        }
      }, TYPING_TIMEOUT);
    }

    // ── Init: storage watchers + document listeners ───────────────────
    async function initialize() {
      if (!checkExtensionContext()) return;
      // Diagnostic hook for scripts/bench-cache-fanout.mjs. Gated on the
      // existing debug flag so a normal page carries no counter attribute.
      try {
        countIndexRebuilds = await debugModeItem.getValue();
      } catch {
        countIndexRebuilds = false;
      }
      // Read confetti preference
      try {
        confettiEnabled = await confettiEnabledItem.getValue();
      } catch {
        captureMessage("Failed to read confetti preference", "warning", {
          action: "initialize",
        });
      }

      // Check blocked sites list — skip expansion on blocked hostnames
      try {
        const blockedSites = await blockedSitesItem.getValue();
        isBlocked = isHostnameBlocked(window.location.hostname, blockedSites);
      } catch {
        captureMessage("Failed to read blocked sites", "warning", {
          action: "initialize",
        });
      }

      // Read user-configured typing timeout (falls back to TIMING.TYPING_TIMEOUT)
      try {
        const stored = await typingTimeoutItem.getValue();
        TYPING_TIMEOUT = Math.max(50, Math.min(2000, stored));
      } catch {
        // Use the compile-time default if storage is unavailable
      }

      // Load preview settings
      try {
        previewSettings.enabled = await snippetPreviewEnabledItem.getValue();
        previewSettings.triggerPrefix =
          await snippetPreviewPrefixItem.getValue();
        previewSettings.keyboardShortcut =
          await snippetPreviewShortcutItem.getValue();
      } catch {
        captureMessage("Failed to load preview settings", "warning", {
          action: "initialize",
        });
      }

      // Only read/index the library on pages the user can actually type in.
      // Idle/read-only tabs then carry no cache watcher either, so a write
      // never fans out to them.
      if (documentHasEditable(document)) {
        await activateCache();
      }

      // Initialize preview UI only when preview is enabled AND this host is
      // not blocked. On a blocked site we inject nothing at all — otherwise
      // the preview host element and tooltip live in the page DOM for the
      // whole session, which is the opposite of what "hide on this site"
      // promises.
      if (previewSettings.enabled && !isBlocked) {
        // The palette is injected into the page, where the extension's stylesheet
        // does not apply, so it has to be told which interface font to use. Read
        // it before init() because the @font-face for that family has to be in
        // the shadow root's <style> the moment it is built.
        // Awaited, not floated: initialize() is already async, and the
        // readiness marker below must not be published before the shadow root
        // exists — show() bails silently if the container is missing, so a fast
        // typist would see no palette at all.
        let uiFont: UiFont = DEFAULT_UI_FONT;
        try {
          uiFont = await uiFontItem.getValue();
        } catch (error) {
          captureError(error, { action: "previewInitFont" });
        }
        snippetPreviewUI.init(uiFont);
        snippetPreviewUI.setEventHandlers(
          handlePreviewSnippetSelection,
          hidePreview
        );
      }

      registerRuntimeListeners();

      // An editor can appear after init (SPAs, late-rendered modals). Activate
      // on the first focus of one; the check itself is a few property reads.
      document.addEventListener(
        "focusin",
        (event) => {
          if (!isEditableTarget(event.target)) return;
          void activateCache();
        },
        true
      );

      // Readiness marker: input listeners are bound only after init (e2e waits on this).
      document.documentElement.setAttribute("data-clipio-ready", "true");
    }

    // ── Preview Helper Functions ──────────────────────────────────────

    function showPreview(
      element: HTMLElement,
      filteredSnippets: FilteredSnippet[],
      cursorPos: number
    ): void {
      debugLog("preview:show", {
        snippetCount: filteredSnippets.length,
      }).catch(() => {});

      if (!previewSettings.enabled || !snippetPreviewUI) {
        return;
      }

      // cursorPos must be forwarded: without it calculatePreviewPosition has no
      // caret to measure and falls back to the element's bottom-right corner, so
      // the palette rendered under the whole field instead of at the caret.
      const position = calculatePreviewPosition(element, cursorPos);
      snippetPreviewUI.show(position, filteredSnippets);
    }

    function hidePreview(): void {
      snippetPreviewUI.hide();
      lastTriggerState = null;
    }

    function handlePreviewKeyboard(event: KeyboardEvent): boolean {
      if (!previewSettings.enabled || !snippetPreviewUI.isVisible()) {
        return false;
      }
      // Defence in depth: init() is already gated on !isBlocked, so a visible
      // preview on a blocked host should be impossible. If the user blocks
      // the site mid-session the UI may still be up, and this path performs
      // the actual insertion — so re-check here.
      if (isBlocked) {
        hidePreview();
        return false;
      }

      return snippetPreviewUI.handleKeyDown(event);
    }

    function handlePreviewTriggerDetection(
      element: HTMLElement,
      text: string,
      cursorPos: number
    ): void {
      if (!previewSettings.enabled) return;

      if (!text || cursorPos <= 0) {
        hidePreview();
        return;
      }

      const triggerResult = detectPreviewTrigger(
        text,
        cursorPos,
        previewSettings
      );

      if (!triggerResult) {
        hidePreview();
        return;
      }

      const { query } = triggerResult;

      // For empty query (just prefix), show all snippets; otherwise filter
      const filteredSnippets =
        query === ""
          ? snippets.map((snippet) => ({
              snippet,
              relevanceScore: 1,
              highlightRanges: [],
            }))
          : fuzzyMatchSnippets(query, snippets);

      debugLog("preview:filter", {
        count: filteredSnippets.length,
        totalSnippets: snippets.length,
      }).catch(() => {});

      if (filteredSnippets.length === 0) {
        hidePreview();
        return;
      }

      // Store current state for snippet insertion
      lastTriggerState = { text, cursorPos, element };
      showPreview(element, filteredSnippets, cursorPos);
    }

    function handlePreviewSnippetSelection(selectedSnippet: FilteredSnippet) {
      if (!lastTriggerState) return;

      const { text, cursorPos, element, manual } = lastTriggerState;

      // Manual shortcut selection: insert at the caret without replacing any
      // existing text (there is no "/" trigger to replace).
      if (manual) {
        if (
          element instanceof HTMLInputElement ||
          element instanceof HTMLTextAreaElement
        ) {
          insertSnippetInInput(element, selectedSnippet, cursorPos, cursorPos);
        } else if (element.isContentEditable) {
          insertSnippetInContentEditable(
            element,
            selectedSnippet,
            cursorPos,
            cursorPos
          );
        }
        hidePreview();
        return;
      }

      const triggerResult = detectPreviewTrigger(
        text,
        cursorPos,
        previewSettings
      );

      if (!triggerResult) return;

      const { startPos, endPos } = triggerResult;

      // Insert the snippet using existing expansion logic
      if (
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement
      ) {
        insertSnippetInInput(element, selectedSnippet, startPos, endPos);
      } else if (element.isContentEditable) {
        insertSnippetInContentEditable(
          element,
          selectedSnippet,
          startPos,
          endPos
        );
      }

      hidePreview();
    }

    async function insertSnippetInInput(
      element: HTMLInputElement | HTMLTextAreaElement,
      filteredSnippet: FilteredSnippet,
      startPos: number,
      endPos: number
    ) {
      if (isPasswordInput(element)) return; // defence in depth
      const snippet = filteredSnippet.snippet;
      const beforeText = element.value.substring(0, startPos);
      const afterText = element.value.substring(endPos);

      try {
        const { content: processedContent } = await processSnippetContent(
          snippet.content
        );

        element.value = beforeText + processedContent + afterText;
        const newCursorPos = beforeText.length + processedContent.length;
        element.setSelectionRange(newCursorPos, newCursorPos);

        // Trigger change event
        element.dispatchEvent(new Event("input", { bubbles: true }));

        // Track usage
        await recordSnippetInsertion(snippet.id, window.location.hostname);

        // Show confetti if enabled
        if (confettiEnabled) {
          const rect = element.getBoundingClientRect();
          const pos = {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          };
          showConfetti(pos.x, pos.y);
        }

        // Mark as just expanded to prevent redundant triggers.
        // Unlike expandSnippet, no synthetic input is dispatched here, so the
        // flag is deliberately left set: the next genuine input event consumes
        // it, which stops the freshly inserted snippet content from
        // immediately re-triggering expansion.
        justExpanded = true;
      } catch (error) {
        captureError(error, { action: "insertSnippetInInput" });
      }
    }

    async function insertSnippetInContentEditable(
      element: HTMLElement,
      filteredSnippet: FilteredSnippet,
      startPos: number,
      endPos: number
    ) {
      const snippet = filteredSnippet.snippet;

      try {
        const { content: processedContent } = await processSnippetContent(
          snippet.content,
          true
        );

        if (!processedContent?.trim()) {
          captureMessage(
            "Preview insertion skipped: empty processed content",
            "warning",
            {
              action: "insertSnippetInContentEditable",
              snippetId: snippet.id,
              shortcut: snippet.shortcut,
              hostBucket: hostBucket(window.location.hostname),
            }
          );
          debugLog("preview:insert-skipped", {
            reason: "empty-processed-content",
            shortcut: snippet.shortcut,
            snippetId: snippet.id,
          }).catch(() => {});
          return;
        }

        const tempDiv = document.createElement("div");
        tempDiv.innerHTML = processedContent;

        // The image baseline for an image-only snippet, before any node moves.
        const imagesBefore = element.querySelectorAll("img").length;

        // Locate the cursor marker BEFORE moving nodes into the fragment so the
        // lookup is scoped to the current insertion only.
        const cursorMarker = tempDiv.querySelector(
          '[data-clipio-cursor="true"]'
        ) as HTMLElement | null;

        const fragment = document.createDocumentFragment();
        while (tempDiv.firstChild) fragment.appendChild(tempDiv.firstChild);
        const lastInsertedNode = fragment.lastChild;

        const located = locateTextRange(element, startPos, endPos);
        if (!located) {
          // Fallback: append when no text node covers the trigger range.
          element.appendChild(fragment);
        } else {
          const { startNode, startOffset, endNode, endOffset } = located;
          if (startNode === endNode) {
            // Trigger is fully contained in one text node — split around it.
            const fullText = startNode.textContent || "";
            const beforeText = fullText.substring(0, startOffset);
            const afterText = fullText.substring(endOffset);
            startNode.textContent = beforeText;
            if (afterText) {
              const afterNode = document.createTextNode(afterText);
              startNode.parentNode?.insertBefore(
                afterNode,
                startNode.nextSibling
              );
              startNode.parentNode?.insertBefore(fragment, afterNode);
            } else {
              startNode.parentNode?.insertBefore(
                fragment,
                startNode.nextSibling
              );
            }
          } else {
            const range = document.createRange();
            range.setStart(startNode, startOffset);
            range.setEnd(endNode, endOffset);
            range.deleteContents();
            // insertNode handles fragments spanning different subtrees,
            // unlike insertBefore which requires the reference node to share
            // the caller's parent.
            range.insertNode(fragment);
          }
        }

        // Place the caret after the cursor marker (if present), otherwise at
        // the end of the inserted fragment.
        const sel = window.getSelection();
        if (sel) {
          if (cursorMarker?.isConnected) {
            const cursorRange = document.createRange();
            cursorRange.setStartAfter(cursorMarker);
            cursorRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(cursorRange);
            cursorMarker.remove();
          } else if (lastInsertedNode?.parentNode) {
            const cursorRange = document.createRange();
            cursorRange.setStartAfter(lastInsertedNode);
            cursorRange.collapse(true);
            sel.removeAllRanges();
            sel.addRange(cursorRange);
          }
        }

        justExpanded = true;
        element.dispatchEvent(new Event("input", { bubbles: true }));
        // Rejected by the trust boundary — clear it here. See expandSnippet.
        justExpanded = false;

        const insertionStuck = await verifyInsertionSuccessForContentEditable(
          element,
          processedContent,
          imagesBefore
        );
        if (!insertionStuck) {
          reportInsertionReverted("contenteditable");
        }

        // Track usage
        await recordSnippetInsertion(snippet.id, window.location.hostname);

        // Show confetti if enabled
        if (confettiEnabled) {
          const rect = element.getBoundingClientRect();
          const pos = {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          };
          showConfetti(pos.x, pos.y);
        }
      } catch (error) {
        captureError(error, { action: "insertSnippetInContentEditable" });
      }
    }

    function registerRuntimeListeners() {
      // ── Trust boundary ────────────────────────────────────────────
      // These two capture-phase listeners are the only path from page-authored
      // events into every handler below them (handleInput,
      // handleContentEditableInput, handleKeyDown, handlePreviewKeyboard, the
      // manual preview shortcut, and the preview onSelect insertion path).
      //
      // A Chrome isolated world shares the DOM event graph with the page, so
      // page-dispatched synthetic events ARE delivered here. `isTrusted` is
      // read-only and UA-set: page script cannot forge a true value, it can
      // only produce events that are false. Rejecting them stops a hostile
      // page from driving our own expansion — most importantly from forcing
      // a {{clipboard}} snippet to run document.execCommand("paste") into a
      // field the page owns.
      //
      const isUserGesture = (event: Event): boolean => event.isTrusted;

      document.addEventListener(
        "input",
        (event) => {
          if (!isUserGesture(event)) return;
          const target = event.target as HTMLElement;
          // No password gate here: handleInput must still run so that its first
          // action — consuming the one-shot `justExpanded` flag — happens for
          // every keystroke. Bailing out above it would let the flag survive a
          // password-field keystroke and swallow the next genuine one in a
          // normal field, losing that keystroke's preview detection and debounce.
          // handleInput declines password inputs itself.
          if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") {
            handleInput(event);
          } else if (target.isContentEditable) {
            handleContentEditableInput(event);
          }
        },
        true
      );

      document.addEventListener(
        "keydown",
        (event) => {
          if (!isUserGesture(event)) return;

          // Handle preview keyboard navigation first
          if (handlePreviewKeyboard(event)) {
            return; // Preview handled the event
          }

          // Handle global preview keyboard shortcut
          // Blocked hosts must not open the preview either — this branch
          // renders the entire snippet list (labels, shortcuts, previews)
          // into the page. handleInput / handleKeyDown already bail on
          // isBlocked; this one did not.
          if (previewSettings.enabled && !isBlocked) {
            // Compare the whole chord with the shared parser. The old literal
            // `shortcut.includes("ctrl")` no longer matched once the stored
            // default became the platform-neutral `Mod+Shift+Space`, so the
            // preview shortcut silently stopped opening on a clean install.
            const parsedShortcut = parseShortcut(
              previewSettings.keyboardShortcut
            );
            const isShortcutMatch = parsedShortcut
              ? matchesShortcut(parsedShortcut, event)
              : false;

            if (isShortcutMatch) {
              const target = event.target as HTMLElement;
              if (
                (target.tagName === "INPUT" ||
                  target.tagName === "TEXTAREA" ||
                  target.isContentEditable) &&
                !isPasswordInput(event.target)
              ) {
                event.preventDefault();
                const text =
                  target.tagName === "INPUT" || target.tagName === "TEXTAREA"
                    ? (target as HTMLInputElement | HTMLTextAreaElement).value
                    : target.textContent || "";
                const cursorPos =
                  target.tagName === "INPUT" || target.tagName === "TEXTAREA"
                    ? (target as HTMLInputElement | HTMLTextAreaElement)
                        .selectionStart || 0
                    : getCaretTextOffset(target);

                // Manual shortcut always opens the full snippet list at the
                // caret, whether or not the field already contains text or a
                // "/" trigger prefix (regression: cursorPos was hardcoded 0 and
                // non-empty fields were routed to trigger detection, which
                // required a "/" prefix before showing anything).
                const allSnippets = snippets.map((snippet) => ({
                  snippet,
                  relevanceScore: 1,
                  highlightRanges: [],
                }));
                if (allSnippets.length > 0) {
                  lastTriggerState = {
                    text,
                    cursorPos,
                    element: target,
                    manual: true,
                  };
                  showPreview(target, allSnippets, cursorPos);
                } else {
                  hidePreview();
                }
                return;
              }
            }
          }

          const target = event.target as HTMLElement;
          if (
            target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable
          ) {
            // handleKeyDown declines password inputs itself.
            handleKeyDown(event);
          }
        },
        true
      );

      // Cancel pending expansion when the user leaves the field
      document.addEventListener(
        "focusout",
        () => {
          if (typingTimer) {
            clearTimeout(typingTimer);
            typingTimer = null;
          }
          hidePreview();
        },
        true
      );

      confettiEnabledItem.watch((newVal: boolean) => {
        if (!checkExtensionContext()) return;
        confettiEnabled = newVal;
      });

      // Watch blocklist — dynamically block/unblock this hostname
      blockedSitesItem.watch((newSites: string[]) => {
        if (!checkExtensionContext()) return;
        isBlocked = isHostnameBlocked(window.location.hostname, newSites);
      });

      // Watch typing timeout — apply changes from Developers tab without reload
      typingTimeoutItem.watch((newTimeout: number) => {
        if (!checkExtensionContext()) return;
        TYPING_TIMEOUT = Math.max(50, Math.min(2000, newTimeout));
        debugLog("config:typingTimeout", {
          timeout: newTimeout,
        }).catch(() => {});
      });

      // Watch preview settings — apply changes from Options without reload
      snippetPreviewEnabledItem.watch((newEnabled: boolean) => {
        if (!checkExtensionContext()) return;
        previewSettings.enabled = newEnabled;
        if (!newEnabled) {
          hidePreview();
        }
      });

      snippetPreviewPrefixItem.watch((newPrefix: string) => {
        if (!checkExtensionContext()) return;
        previewSettings.triggerPrefix = newPrefix;
        hidePreview(); // Hide current preview as trigger may have changed
      });

      snippetPreviewShortcutItem.watch((newShortcut: string) => {
        if (!checkExtensionContext()) return;
        previewSettings.keyboardShortcut = newShortcut;
      });

      // Cleanup preview UI on page unload
      window.addEventListener("beforeunload", () => {
        snippetPreviewUI.cleanup();
      });
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initialize);
    } else {
      initialize();
    }
  },
});
