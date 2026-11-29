/**
 * Content actions — the controls that act on open tabs.
 *
 * Refreshing the cache and pinging a content script are grouped because they
 * answer the same question: "is Clipio available in my open tabs?" The snapshot
 * toolkit above is about collecting a report, so a separator keeps those
 * different jobs apart. The debug switch and log stay registry-driven and sit
 * below the rows in `SectionFooter`.
 */

import { useState } from "react";
import { RefreshCw } from "lucide-react";

import { useFeedback } from "@/components/feedback/FeedbackProvider";
import { useControlConfirmation } from "@/components/feedback/use-control-confirmation";
import { Button } from "@/components/ui/button";
import { ControlConfirmation } from "@/components/ui/control-confirmation";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { isDiagnosableTab } from "@/lib/diagnostics";
import { MESSAGE, sendMessage } from "@/lib/protocol";
import { captureError } from "@/lib/sentry";
import { i18n } from "#i18n";

export function DiagnosticsPanel() {
  const [pinging, setPinging] = useState(false);
  const [cacheBusy, setCacheBusy] = useState(false);
  const { confirmed, show, reset } = useControlConfirmation();
  const { announce, showBanner, dismissBanner } = useFeedback();

  const fail = (message: string) => {
    reset();
    showBanner({
      source: "diagnostics",
      scope: "diagnostics",
      severity: "error",
      message,
    });
  };

  const succeed = (message: string) => {
    show();
    announce(message);
    dismissBanner("diagnostics", { runOnDismiss: false });
  };

  // A refresh has no icon to flip: the confirmation state belongs to the ping
  // button, so reusing it would claim a content script answered when only the
  // cache was rewritten. A live announcement is the right feedback here.
  const announceRefresh = (message: string) => {
    announce(message);
    dismissBanner("diagnostics", { runOnDismiss: false });
  };

  const ping = async () => {
    setPinging(true);
    try {
      const tabs = await browser.tabs.query({});
      const tab = tabs.find(isDiagnosableTab);
      if (!tab) {
        setPinging(false);
        fail(i18n.t("options.developers.contentScriptHealth.errorNoTab"));
        return;
      }
      // Rejects when the tab has no content script listening — which is the
      // normal case on a chrome:// page, on a tab that loaded before the
      // extension did, or on any page the user has excluded. That is the answer
      // the user wants, not an error worth surfacing differently.
      // `undefined` before the tabId is not redundant: the protocol types a
      // payload-less message as `(data?: undefined, ...args)`, so the placeholder
      // is what tells the overload the next argument is the tab.
      const alive = await sendMessage(MESSAGE.CONTENT_PING, undefined, tab.id)
        .then(() => true)
        .catch(() => false);
      setPinging(false);
      if (alive) {
        succeed(i18n.t("options.developers.contentScriptHealth.pong"));
      } else {
        fail(
          i18n.t("options.developers.contentScriptHealth.errorNoContentScript")
        );
      }
    } catch {
      setPinging(false);
      fail(i18n.t("options.developers.contentScriptHealth.errorGeneric"));
    }
  };

  const refreshCache = async () => {
    setCacheBusy(true);
    try {
      const { count } = await sendMessage(MESSAGE.CACHE_REFRESH);
      announceRefresh(
        i18n.t("options.developers.contentActions.cacheRefreshed", count)
      );
    } catch (error) {
      captureError(error, { action: "refreshContentCache" });
      fail(i18n.t("options.developers.contentActions.cacheRefreshFailed"));
    } finally {
      setCacheBusy(false);
    }
  };

  return (
    <section
      className="mb-6"
      aria-labelledby="content-actions-heading"
      data-testid="section-content-actions"
    >
      <div className="mb-3">
        <h2
          id="content-actions-heading"
          className="text-sm font-medium text-foreground"
        >
          {i18n.t("options.developers.contentActions.title")}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {i18n.t("options.developers.contentActions.description")}
        </p>
      </div>
      <div
        className="flex flex-wrap items-center gap-2"
        data-testid="card-content-script-health"
      >
        <Button
          size="sm"
          variant="default"
          className="h-8"
          onClick={ping}
          disabled={pinging}
          // The spinner carries its own accessible name; without this the button
          // would be announced as "Loading… Pinging…" instead of its visible label.
          aria-label={
            pinging
              ? i18n.t("options.developers.contentScriptHealth.pinging")
              : undefined
          }
        >
          {pinging ? (
            <>
              <Spinner className="mr-1.5 size-3.5 motion-reduce:hidden" />
              {i18n.t("options.developers.contentScriptHealth.pinging")}
            </>
          ) : (
            i18n.t("options.developers.contentScriptHealth.pingButton")
          )}
        </Button>
        <Button
          size="sm"
          variant="default"
          className="h-8"
          onClick={refreshCache}
          disabled={cacheBusy}
          data-testid="button-refresh-cache"
          aria-label={
            cacheBusy
              ? i18n.t("options.developers.contentActions.refreshingCache")
              : undefined
          }
        >
          {cacheBusy ? (
            <>
              <Spinner className="mr-1.5 size-3.5 motion-reduce:hidden" />
              {i18n.t("options.developers.contentActions.refreshingCache")}
            </>
          ) : (
            <>
              <Icon icon={RefreshCw} className="mr-1.5" />
              {i18n.t("options.developers.contentActions.refreshCache")}
            </>
          )}
        </Button>
        {confirmed && (
          <ControlConfirmation
            label={i18n.t("options.developers.contentScriptHealth.pong")}
            className="ml-2 self-center"
          />
        )}
      </div>
    </section>
  );
}
