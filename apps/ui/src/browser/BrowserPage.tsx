import { Cog6ToothIcon } from "@heroicons/react/24/outline";
import { useMemo } from "react";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { Tip } from "../design/tip";
import { useSpace } from "../spaces/SpaceLayout";
import { LiveView } from "./LiveView";
import { NewTabPage } from "./NewTabPage";
import type { BrowserLive } from "./useBrowserLive";

/** The space's Browser view (browser.md section 3): the one session every job and run in the space shares. */
export function BrowserPage() {
  const space = useSpace();
  const me = useSession().data;
  const can = useCan(space);
  const people = useTool("people.list", {}, { enabled: can("people.list") });
  const jobs = useTool("jobs.list", {}, { space: space.id, enabled: can("jobs.list") });
  const names = useMemo(
    () => new Map((people.data?.items ?? []).map((p) => [p.id, p.name || p.email || "You"])),
    [people.data],
  );
  const titles = useMemo(() => new Map((jobs.data?.items ?? []).map((j) => [j.id, j.title])), [jobs.data]);

  return (
    // The browser is the page: no header or padding, edge to edge in the main area.
    <div className="flex h-full min-h-[28rem] flex-col">
      <h1 className="sr-only">Browser</h1>
      <LiveView
        bleed
        spaceId={space.id}
        spaceName={space.name}
        meId={me?.id}
        nameOf={(id) => names.get(id)}
        ownerName={(owner) => titles.get(owner)}
        newTabPage={(live) => (
          <NewTabWithSites live={live} spaceId={space.id} mayList={can("browser.sites")} />
        )}
        toolbarEnd={<BrowserSettingsButton spaceId={space.id} may={can("browser.sites")} />}
      />
    </div>
  );
}

/** A quiet icon link in the browser's toolbar. */
export const TOOLBAR_LINK =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 coarse:size-11";

/** The gear at the end of the browser's toolbar that opens the space's Browser settings, for someone who may. */
export function BrowserSettingsButton({ spaceId, may }: { spaceId: string; may: boolean }) {
  if (!may) return null;
  return (
    <Tip label="Browser settings" side="bottom">
      <Link to={`/spaces/${spaceId}/settings/browser`} aria-label="Browser settings" className={TOOLBAR_LINK}>
        <Cog6ToothIcon aria-hidden="true" className="size-5" />
      </Link>
    </Tip>
  );
}

/**
 * A new tab's page with the sites the browser is signed in to as tiles. Mounted only while a new tab shows, so the
 * browser is already running: asking for the sites starts it otherwise.
 */
function NewTabWithSites({
  live,
  spaceId,
  mayList,
}: {
  live: BrowserLive;
  spaceId: string;
  mayList: boolean;
}) {
  const sites = useTool("browser.sites", {}, { space: spaceId, enabled: mayList, staleTime: 60_000 });
  return <NewTabPage live={live} sites={sites.data?.sites} />;
}
