import { Link, Navigate, useLocation, useParams } from "react-router";
import { useTool } from "../api/hooks";
import { EmptyState, ErrorBlock, Loaded, Page } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { HostMarker, onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";
import { AppCard } from "./AppCard";
import { isHomeAppState } from "./home";
import { APP_PAGE_CLASS, AppStage, useShowWarmApp } from "./WarmAppPages";

/** The space's apps (screens.md §2) as v1's cards: drafts and installed ones, with install, test and uninstall in place. */
export function AppsPage() {
  const space = useSpace();
  const apps = useTool("apps.list", {}, { space: space.id });
  const installed = apps.data?.items.filter((a) => a.status === "installed" && a.enabled).length ?? 0;
  return (
    <Page
      title="Apps"
      description={
        apps.data
          ? `Apps in ${space.name}. ${installed} of ${apps.data.items.length} on.`
          : `Apps in ${space.name}.`
      }
    >
      <Loaded
        query={apps}
        label="Loading apps"
        empty={
          <EmptyState
            title="No apps in this space yet"
            action={
              <Link to={`/spaces/${space.id}/jobs/new`} className={buttonLinkClass("neutral")}>
                Start a job
              </Link>
            }
          >
            Ask a job to build one. It shares this space's files, memory and jobs.
          </EmptyState>
        }
        isEmpty={(d) => d.items.length === 0}
      >
        {(d) => (
          <div className="flex flex-col gap-4">
            {onHost(space) ? <HostMarker nodeName={space.homeNodeName} /> : null}
            {d.items.map((a) => (
              <AppCard key={a.id} app={a} space={space} />
            ))}
          </div>
        )}
      </Loaded>
    </Page>
  );
}

/**
 * One app as a page: the frame alone fills the main area, rounded, with no header or border. Manage, Reload and
 * Uninstall are in the app's right-click menu in the panel. Inside a space the frame itself lives in the space's warm
 * pool (WarmAppPages), so leaving and coming back finds the app as it was; this route only checks the app is there
 * and says which one to show.
 */
export function AppPage() {
  const space = useSpace();
  const { appId = "" } = useParams();
  const apps = useTool("apps.list", {}, { space: space.id });
  const app = apps.data?.items.find((a) => a.id === appId);
  // Opened as the space's Home app (apps.md section 3a): if it can't load, the space opens on the new job page.
  const asHome = isHomeAppState(useLocation().state);
  const missing = apps.isError || (apps.isSuccess && !app);
  const shownWarm = useShowWarmApp(missing ? null : { spaceId: space.id, appId, asHome });
  // The space's index only sends a Home app it found installed; one removed meanwhile falls back quietly too.
  if (asHome && missing) return <Navigate to={spacePath(space.id)} replace />;
  if (apps.isError) return <ErrorBlock error={apps.error} onRetry={() => void apps.refetch()} />;
  if (apps.isSuccess && !app) {
    return (
      <Page title="App not found">
        <EmptyState
          title="That app isn't in this space"
          action={
            <Link to={`/spaces/${space.id}/apps`} className={buttonLinkClass("neutral")}>
              Back to Apps
            </Link>
          }
        >
          It may have been uninstalled.
        </EmptyState>
      </Page>
    );
  }
  if (shownWarm) return null;
  return (
    <div className={APP_PAGE_CLASS}>
      <AppStage spaceId={space.id} appId={appId} asHome={asHome} visible />
    </div>
  );
}
