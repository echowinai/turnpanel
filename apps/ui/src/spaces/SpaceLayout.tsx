import type { Space } from "@turnpanel/api";
import { useMemo } from "react";
import { Link, Navigate, Outlet, useLocation, useOutletContext, useParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useSpaceStream, useTool } from "../api/hooks";
import { type HomeAppState, opensHomeApp, usableHomeApp } from "../apps/home";
import { WarmAppPages } from "../apps/WarmAppPages";
import { useSession } from "../auth/session";
import { AppSkeleton, ChatSkeleton, PageSkeleton } from "../design/kit";
import { splashStyle, swatchFor } from "../design/splash";
import { PresenceReporter } from "../people/PresenceViews";
import { PortWatcher } from "../ports/PortWatcher";
import { migrationOf } from "../rail/markers";
import { backgroundAgentSettingsPath } from "../settings/background-agent-link";
import { useShellSpaces } from "../shell/context";
import { Sheet } from "../shell/Sheet";
import { QuickTerminal } from "../terminal/QuickTerminal";
import { MigrationBanner } from "./MigrationBanner";
import { OfflineBanner } from "./OfflineBanner";
import { PreparingBanner } from "./PreparingBanner";
import { ResourceBanner } from "./ResourceBanner";
import { PlaceKeeper, placeTarget, readPlace } from "./resume";
import { spacePath } from "./sections";

/** The space the current route is inside. */
export const useSpace = () => useOutletContext<Space>();

/**
 * Inside a space (screens.md §2): the sheet in the space's own splash colour. The panel beside it belongs to the
 * frame (shell/Frame.tsx), which resizes it, folds it away (Cmd/Ctrl+B, remembered) and uses a drawer below 768px.
 */
export function SpaceLayout() {
  const { spaces } = useShellSpaces();
  const { spaceId } = useParams();
  const listed = spaces.find((s) => s.id === spaceId);
  // Lists leave a Director space out (director.md section 2), yet its owner reaches its jobs and tools by link:
  // a space missing from the list is asked for by id, and only then said to be unavailable.
  const direct = useTool(
    "spaces.get",
    {},
    { space: spaceId, enabled: Boolean(spaceId) && !listed, retry: false },
  );
  const space = listed ?? direct.data;
  const me = useSession().data;
  const staging = space && migrationOf(space);
  useSpaceStream(staging ? undefined : space?.id);

  if (!space && direct.isPending && direct.fetchStatus !== "idle") {
    return (
      <Sheet label="Space">
        <PageSkeleton label="Loading space" />
      </Sheet>
    );
  }
  if (!space) {
    const first = spaces[0];
    return (
      <Sheet label="Space not found">
        <div className="mx-auto flex max-w-[72ch] flex-col gap-3 px-4 py-6 sm:px-6">
          <h1 className="font-display text-h2 font-semibold">That space isn't available</h1>
          <p className="text-body text-ink-muted">
            It may have been archived, or you may not have access to it. Ask a space admin to add you.
          </p>
          {first ? (
            <Link className="text-ui font-medium text-rail-active underline" to={spacePath(first.id)}>
              Go to {first.name}
            </Link>
          ) : null}
        </div>
      </Sheet>
    );
  }

  if (staging)
    return (
      <Sheet label={space.name}>
        <MigrationBanner space={space} />
      </Sheet>
    );
  return (
    <div style={splashStyle(swatchFor(space.id))} className="relative flex min-h-0 min-w-0 flex-1">
      <Sheet label={space.name}>
        <PresenceReporter spaceId={space.id} />
        <PortWatcher space={space} />
        {me ? <PlaceKeeper personId={me.id} spaceId={space.id} /> : null}
        {/* App pages stay warm beside the routes while the person is elsewhere. */}
        <WarmAppPages
          banners={
            <>
              <OfflineBanner space={space} />
              {space.kind === "regular" && space.sandbox === "vm" ? (
                <VmMigrationPrompt space={space} />
              ) : null}
              <BackgroundAgentBanner space={space} />
              <PreparingBanner space={space} />
              <ResourceBanner space={space} />
            </>
          }
        >
          <Outlet context={space} />
        </WarmAppPages>
      </Sheet>
      <QuickTerminal space={space} />
    </div>
  );
}

export function VmMigrationPrompt({ space }: { space: Space }) {
  const can = useCan(space);
  const runtime = `/spaces/${space.id}/settings/runtime`;
  const location = useLocation();
  const enabled =
    can("nodes.list") && can("spaces.move") && can("space.migrate") && location.pathname !== runtime;
  const nodes = useTool("nodes.list", {}, { enabled, retry: false });
  const home = nodes.data?.items.find((n) => n.id === space.homeNodeId);
  if (!enabled || home?.platform !== "darwin") return null;
  const moving = nodes.data?.moves.some(
    (m) => m.spaceId === space.id && m.convertToContainer && !m.finishedAt,
  );
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-well px-4 py-2 text-ui">
      <span>
        {moving
          ? `Moving ${space.name} to a container.`
          : `VM spaces are deprecated. Migrate ${space.name} to a container.`}
      </span>
      <Link className="font-medium link" to={runtime}>
        {moving ? "View progress" : "Review migration"}
      </Link>
    </div>
  );
}

function BackgroundAgentBanner({ space }: { space: Space }) {
  const mayEdit = useCan(space)("space.settings.set");
  const settings = useTool("space.settings.get", {}, { space: space.id, enabled: mayEdit });
  const location = useLocation();
  if (
    !mayEdit ||
    !settings.data ||
    settings.data.backgroundAgent !== undefined ||
    location.pathname.endsWith("/settings/models")
  )
    return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-line bg-well px-4 py-2 text-ui">
      <span>Choose a background agent to maintain shared memories and skills in {space.name}.</span>
      <Link to={backgroundAgentSettingsPath(space.id)} className="font-medium link">
        Set up background agent
      </Link>
    </div>
  );
}

/**
 * `/spaces/:id`, where opening a space lands. First where the person left off in it (screens.md section 2, "Coming
 * back"), when that page is still there: a job that wasn't deleted, an app still installed and turned on. Otherwise
 * the person's Home app when they chose one that still loads (apps.md section 3a), and Jobs (the new job page) when
 * not. If an answer fails it goes on to the next, so it always opens something. `?home` (a double click on the space's
 * rail tile) asks for the Home app first, and resumes as usual when there is none.
 */
export function SpaceIndex() {
  const { spaceId = "" } = useParams();
  const toHome = opensHomeApp(useLocation().search);
  const me = useSession().data;
  const place = useMemo(() => (me ? readPlace(me.id, spaceId) : null), [me, spaceId]);
  const target = place ? placeTarget(place.path) : null;
  const job = useTool(
    "jobs.get",
    { jobId: target?.kind === "job" ? target.id : "", afterSeq: 0, limit: 1 },
    { space: spaceId, enabled: target?.kind === "job", retry: false },
  );
  const home = useTool("apps.home", {}, { space: spaceId });
  const chosen = home.data?.appId ?? null;
  const apps = useTool(
    "apps.list",
    {},
    { space: spaceId, enabled: Boolean(chosen) || target?.kind === "app" },
  );

  // While it decides, the sheet shows the shape of where it is going: the chat, an app or a page.
  const waiting =
    target?.kind === "job" ? (
      <ChatSkeleton label="Opening the job" />
    ) : target?.kind === "app" || toHome || chosen ? (
      <AppSkeleton label="Opening the app" />
    ) : (
      <PageSkeleton label="Opening the space" />
    );

  const openHome = (appId: string) => {
    const state: HomeAppState = { homeApp: true };
    return <Navigate to={`/spaces/${spaceId}/apps/${appId}`} replace state={state} />;
  };

  if (toHome) {
    if (home.isPending || (chosen && apps.isPending)) return waiting;
    const appId = usableHomeApp(chosen, apps.data?.items ?? []);
    if (appId) return openHome(appId);
  }

  if (place) {
    if (target?.kind === "job" && job.isPending) return waiting;
    if (target?.kind === "app" && apps.isPending) return waiting;
    const there =
      target?.kind === "job"
        ? job.isSuccess
        : target?.kind === "app"
          ? usableApp(target.id, apps.data?.items ?? [])
          : true;
    if (there) {
      // An app that can't open its session falls back to Jobs, as a Home app does.
      const state: HomeAppState | undefined = target?.kind === "app" ? { homeApp: true } : undefined;
      return <Navigate to={place.path} replace state={state} />;
    }
  }

  if (home.isPending || (chosen && apps.isPending)) return waiting;
  const appId = usableHomeApp(chosen, apps.data?.items ?? []);
  if (appId) return openHome(appId);
  return <Navigate to={spacePath(spaceId)} replace />;
}

/** A remembered app page is still there when the app is installed and turned on. */
const usableApp = (appId: string, apps: readonly { id: string; status: string; enabled: boolean }[]) =>
  apps.some((app) => app.id === appId && app.status === "installed" && app.enabled);
