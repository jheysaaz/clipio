# Cache fan-out benchmark

This benchmark answers "does reloading the snippet cache in every open tab
cost too much?" Run it after building the extension:

```bash
pnpm build
pnpm bench:cache --tabs 5 --snippets 5000 --rounds 5
pnpm bench:cache --tabs 20 --snippets 5000 --rounds 5
```

It seeds a 5,000-snippet library, opens N copies of the E2E test page (all with
the content script active), focuses tab 0, and times a cache write. Each tab
reports:

- `set`: time for the cache signal to be written in the service worker.
- `script`: CDP `Performance.ScriptDuration` delta in that tab's renderer.
- `rebuilds`: how many times the content script rebuilt its shortcut index.

It also times a value-free baseline write to an unwatched key and a small
version-only write, to separate browser storage cost from content-script cost.
The benchmark enables the extension's debug flag so the content script exposes
the exact rebuild counter; the counter is absent on a normal page.

## Before

Chrome for Testing, headless, macOS ARM64, 5 rounds. Rebuild counts are exact;
timings are noisy but show the scaling clearly.

| Tabs | Full-array set | Renderer script total | Rebuilds |
| ---: | -------------: | --------------------: | -------- |
|    5 |         235 ms |                4.7 ms | 1/tab    |
|   20 |         595 ms |               27.4 ms | 1/tab    |

Every tab rebuilt its index after one edit, including tabs nobody was typing
in. WXT implements `watch()` with one `storage.onChanged` listener per item;
Chrome delivers the whole array to every context, and the listener deep-compares
the old and new values before the callback runs.

## After

| Tabs | Version set | Renderer script total | Rebuilds |
| ---: | ----------: | --------------------: | -------- |
|    5 |      1.2 ms |                0.2 ms | 1 total  |
|   20 |      1.8 ms |                0.5 ms | 1 total  |

Only the focused tab rebuilds. Idle tabs have no cache watcher at all, and the
full library is no longer written to `storage.local`: it lives in a dedicated
IndexedDB database and active tabs fetch it on demand from the background. The
only broadcast is a numeric version key.

## Design notes

- The payload is **not** in the disaster-recovery backup. Options can clear that
  backup; doing so must not blank every active tab's snippet list.
- The writer stores the payload first, then increments the version, so a reader
  that sees a new version can never read old data. A failed payload write does
  not increment the version.
- On activation, a tab fetches the cache once. Existing installs fall back to
  the old `local:cachedSnippets` key until their first write migrates the
  payload into IndexedDB.
- An editable added later by an SPA is picked up by a `focusin` listener; no
  MutationObserver is needed.
- Diagnostics groups **Refresh content cache** with **Ping content script**
  in one explained section, separated from the snapshot actions. It sends
  `cache:refresh` to the
  background, which re-reads the authoritative library through the same
  writer as the automatic sync refresh and republishes the payload. A failure
  rejects the message, so the button reports it instead of claiming success
  over a stale cache.
