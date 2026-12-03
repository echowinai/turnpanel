import { ArrowLeftIcon, ChatBubbleLeftIcon } from "@heroicons/react/24/outline";
import type { BrowserLiveState } from "@turnpanel/api/browser-live";
import { useCallback, useMemo, useRef } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { Tip } from "../design/tip";
import { useSpace } from "../spaces/SpaceLayout";
import { BrowserSettingsButton } from "./BrowserPage";
import { LiveView } from "./LiveView";
import { NewTabPage } from "./NewTabPage";

const BACK_TO_JOB =
  "inline-flex h-8 max-w-48 shrink-0 items-center gap-1.5 rounded-full bg-well px-3 text-micro text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 coarse:h-11";

/**
 * A job's browser view (screens.md section 2): the space's browser in the main area, opened on the job's tab,
 * with the way back to the job and the status row (who has control, Take control, Give back) the live view carries.
 */
export function JobBrowserPage() {
  const space = useSpace();
  const { jobId = "" } = useParams();
  const [params] = useSearchParams();
  const me = useSession().data;
  const can = useCan(space);
  const people = useTool("people.list", {}, { enabled: can("people.list") });
  const jobs = useTool("jobs.list", {}, { space: space.id, enabled: can("jobs.list") });
  const names = useMemo(
    () => new Map((people.data?.items ?? []).map((p) => [p.id, p.name || p.email || "You"])),
    [people.data],
  );
  const titles = useMemo(() => new Map((jobs.data?.items ?? []).map((j) => [j.id, j.title])), [jobs.data]);
  const title = titles.get(jobId);
  // Once the job has had a tab here and the last of them closes, there is nothing left to see: back to its chat.
  const navigate = useNavigate();
  const hadTabs = useRef(false);
  const onTabs = useCallback(
    (tabs: BrowserLiveState["tabs"]) => {
      const mine = tabs.some((t) => t.owner === jobId);
      if (mine) hadTabs.current = true;
      else if (hadTabs.current) navigate(`/spaces/${space.id}/jobs/${jobId}`, { replace: true });
    },
    [jobId, navigate, space.id],
  );
  return (
    // As the Browser page: the browser is the page, edge to edge, with the way back to the job in its toolbar.
    <div className="flex h-full min-h-[28rem] flex-col">
      <h1 className="sr-only">{title ?? "Job"}</h1>
      <LiveView
        bleed
        spaceId={space.id}
        spaceName={space.name}
        meId={me?.id}
        nameOf={(id) => names.get(id)}
        ownerName={(owner) => titles.get(owner)}
        focus={{ jobId, tabId: params.get("tab") ?? undefined }}
        newTabPage={(live) => <NewTabPage live={live} />}
        toolbarStart={
          // The way back to the chat is a labelled pill set apart by a divider, so it never reads as a second
          // Back beside the page's own.
          <>
            <Tip label={title ? `Back to ${title}` : "Back to job"} side="bottom">
              <Link to={`/spaces/${space.id}/jobs/${jobId}`} aria-label="Back to job" className={BACK_TO_JOB}>
                <ArrowLeftIcon aria-hidden="true" className="size-4 shrink-0" />
                <ChatBubbleLeftIcon aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 truncate max-sm:hidden">{title ?? "Job"}</span>
              </Link>
            </Tip>
            <span aria-hidden="true" className="h-5 w-px shrink-0 bg-line" />
          </>
        }
        onTabs={onTabs}
        toolbarEnd={<BrowserSettingsButton spaceId={space.id} may={can("browser.sites")} />}
      />
    </div>
  );
}
