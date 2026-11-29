/**
 * Errors raised by the browser while an extension context is being torn down.
 *
 * An MV3 service worker can be stopped as soon as it has no pending work. A
 * storage call already in flight then rejects with one of these messages, and
 * a popup or content script sees the same thing when its page closes mid-call.
 * Chrome reports them as ordinary Error values — there is no typed code to
 * switch on — so the message is the only reliable discriminator.
 *
 * They are not actionable: the caller cannot retry into a context that no
 * longer exists, and the user has nothing to do. Reporting them as errors
 * pollutes Sentry, and because captureError() also records the time of every
 * error it suppresses the review prompt after a completely normal teardown.
 */

// Anchored at both ends: an error that merely mentions a shutdown while
// explaining a real failure must still be reported.
const EXPECTED_SHUTDOWN =
  /^(?:unchecked runtime\.lasterror:\s*)?(?:error:\s*)?(?:the browser is shutting down|extension context invalidated)\.?$/i;

/**
 * Whether an error is the browser closing an extension context under us.
 *
 * Only Error instances are recognised. A plain object or string is left for
 * Sentry to report: silently dropping an unknown shape is worse than an
 * occasional teardown event.
 */
export function isExpectedShutdownError(error: unknown): boolean {
  return error instanceof Error && EXPECTED_SHUTDOWN.test(error.message.trim());
}
