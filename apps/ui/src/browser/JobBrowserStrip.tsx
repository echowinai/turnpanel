import { GlobeAltIcon, HandRaisedIcon } from "@heroicons/react/24/outline";
import { useMemo } from "react";
import { Link } from "react-router";
import { buttonLinkClass } from "../design/link-button";
import type { Item } from "../jobs/transcript";
import { useReviewTarget } from "../jobs/useReviewTarget";
import { jobBrowserPath } from "./paths";
import { tabLabel } from "./useBrowserLive";
import { tabsOfJob, useBrowserTabs, workingTabId } from "./useBrowserTabs";
import { jobUsedBrowser } from "./used";

/**
 * What the job page shows of the job's browser (screens.md section 2): a quiet chip above the composer that opens
 * the browser view ("Browser: shop.example.org Live"), and, while the job waits for a person in the browser, the
 * handoff prompt with an Open browser button. The browser itself never draws over or beside the chat.
 */
export function JobBrowserStrip({
  spaceId,
  jobId,
  items,
}: {
  spaceId: string;
  jobId: string;
  items: readonly Item[];
}) {
  const used = useMemo(() => jobUsedBrowser(items), [items]);
  const { state } = useBrowserTabs(spaceId, used);
  const target = useReviewTarget<HTMLDivElement>(
    "handoff",
    state?.handoff?.jobId === jobId ? jobId : undefined,
  );
  const tabs = tabsOfJob(state, jobId);
  if (!state || tabs.length === 0) return null;
  const handoff = state.handoff?.jobId === jobId ? state.handoff : null;
  const working = workingTabId(state, jobId);
  const tab = tabs.find((t) => t.tabId === working) ?? tabs.find((t) => t.active) ?? tabs.at(-1);
  if (!tab) return null;
  const word = handoff ? "Your turn" : working ? "Live" : "Open";
  const to = jobBrowserPath(spaceId, jobId, tab.tabId);
  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col gap-2 px-4 pt-2 sm:px-8">
      {handoff ? (
        <div
          role="status"
          ref={target}
          tabIndex={-1}
          data-browser-handoff=""
          className="flex flex-wrap items-center gap-2 rounded-lg bg-[color-mix(in_oklab,var(--color-warning)_12%,var(--color-sheet))] px-3 py-2"
        >
          <HandRaisedIcon aria-hidden="true" className="size-4 shrink-0 text-warning" />
          <span className="min-w-0 grow text-ui text-ink">
            <span className="font-medium">{handoff.reason}</span>
            {handoff.site ? <span className="text-ink-muted"> ({handoff.site})</span> : null}
          </span>
          <Link to={to} className={buttonLinkClass("primary", "sm")}>
            Open browser
          </Link>
        </div>
      ) : null}
      <Link
        to={to}
        data-browser-chip=""
        title="Open this job's browser"
        className="inline-flex h-7 w-fit max-w-full items-center gap-1.5 rounded-full bg-well px-2.5 text-micro text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-primary"
      >
        <GlobeAltIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">Browser: {tabLabel(tab)}</span>
        <span className="shrink-0 font-medium text-ink">{word}</span>
      </Link>
    </div>
  );
}
