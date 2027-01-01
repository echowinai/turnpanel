import { Bars3Icon, ClockIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import {
  type ActionRunEvent,
  type AnyAction,
  ApiError,
  actionFromSearch,
  actionRunEvent,
  type Job,
  type Space,
} from "@turnpanel/api";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, Outlet, useLocation, useMatch, useNavigate, useNavigationType } from "react-router";
import { type ActionsApi, ActionsProvider, useActionsApi } from "../actions/context";
import type { ActionEnv } from "../actions/handlers";
import { useCan, useVisibleTools } from "../api/capabilities";
import { useApi, useRailMarkers, useStream, useStreamTopic, useTool, useWorkspaceStream } from "../api/hooks";
import { spaceOpenPath } from "../apps/home";
import { SETUP_FIRST, signInHere } from "../auth/personal";
import { isAdminRole, type Me, useSession } from "../auth/session";
import { announceSignOut, endSessionHere, SIGNED_OUT_PATH } from "../auth/sign-out";
import { usePersonalAccess, useSignInMethods } from "../auth/turnpanel";
import { IconButton } from "../design/button";
import { PageSkeleton } from "../design/kit";
import { splashStyle, swatchFor } from "../design/splash";
import { applySavedTheme, toggleTheme } from "../design/theme";
import { Tip } from "../design/tip";
import { toast } from "../design/toast";
import { useDirectorLive } from "../director/useDirector";
import { useAccountsLive } from "../harnesses/accounts-live";
import { NotificationsListener } from "../inbox/NotificationsListener";
import { useJobArchive } from "../jobs/useJobArchive";
import { NoSpaces, useOnboarding } from "../onboarding/NoSpaces";
import { routeSearchItem, useRecordSearchOpen, useTrackSearchNavigation } from "../palette/history";
import { type ShortcutHandlers, useShellHotkeys } from "../palette/useHotkeys";
import { useWaitingFor } from "../people/useWaitingFor";
import { ForwardRestorer } from "../ports/ForwardRestorer";
import { arrange } from "../rail/layout";
import { Rail, type RailProps } from "../rail/Rail";
import { useRailLayout } from "../rail/useRailLayout";
import { useSidebarPages } from "../recents/app-pages";
import { createRecentNavigation, type RecentDirection, RecentNavigationContext } from "../recents/navigation";
import { RecentsSidebar } from "../recents/RecentsSidebar";
import { readMarks } from "../setup/steps";
import { Walkthrough } from "../setup/Walkthrough";
import { useJobInactivity } from "../sidebar/inactivity";
import { readLastSpace } from "../spaces/resume";
import { SpacePanel } from "../spaces/SpacePanel";
import { spacePath } from "../spaces/sections";
import { drawerControl } from "../terminal/drawer";
import { DirectorVoice, DirectorVoiceButton, useDirectorVoice } from "../voice/DirectorVoice";
import {
  NewSpaceContext,
  type ShellLayout,
  ShellLayoutContext,
  useOpenNewSpace,
  useShellSpaces,
} from "./context";
import { onLink, routeFromLink } from "./desktop";
import { Frame } from "./Frame";
import { useFrameLayout } from "./frame-layout";
import { Sheet } from "./Sheet";
import { ShellPalette, type ShellPaletteHandle } from "./ShellPalette";
import { SHORTCUTS_CHANGED, type ShortcutId, shortcutHint } from "./shortcuts";
import { TitleBar } from "./TitleBar";
import { UpdateNotices } from "./UpdateNotices";
import { titleOrganization, windowTitle } from "./window-title";

const NewSpaceDialog = lazy(() =>
  import("../spaces/NewSpaceDialog").then((m) => ({ default: m.NewSpaceDialog })),
);
const ShortcutsSheet = lazy(() => import("./ShortcutsSheet").then((m) => ({ default: m.ShortcutsSheet })));

const NO_JOBS: Job[] = [];

/** Subscribes to rail markers locally so marker stream updates only re-render the rail, not the shell. */
function ConnectedRail(props: Omit<RailProps, "markers">) {
  const markers = useRailMarkers();
  return <Rail {...props} markers={markers} />;
}

/** The home page opens a regular or local space first when one is available. */
const railSpaces = (spaces: Space[]) => spaces.filter((space) => space.kind !== "super");

/** Shared with Home so the phone drawer returns to the same accessible space. */
function resumeSpace(spaces: Space[], personId: string | undefined) {
  const lastId = personId ? readLastSpace(personId) : null;
  return spaces.find((space) => space.id === lastId) ?? railSpaces(spaces)[0] ?? spaces[0];
}

/** The signed-in frame (screens.md §1): title bar, rail, and whatever the route puts beside the sheet. */
export function Shell({ spaces, me }: { spaces: Space[]; me: Me }) {
  return (
    <DirectorVoice key={me.id} admin={isAdminRole(me.role)}>
      <SignedInFrame spaces={spaces} me={me} />
    </DirectorVoice>
  );
}

function SignedInFrame({ spaces, me }: { spaces: Space[]; me: Me }) {
  const directorVoice = useDirectorVoice();
  const navigate = useNavigate();
  const api = useApi();
  const stream = useStream();
  const { here } = usePersonalAccess();
  const queryClient = useQueryClient();
  const railLayout = useRailLayout();
  useWorkspaceStream();
  useDirectorLive(me.id);
  useAccountsLive();

  const location = useLocation();
  const navigationType = useNavigationType();
  const spaceMatch = useMatch("/spaces/:spaceId/*");
  const inDirector = Boolean(useMatch("/director/*"));
  const selectedId = spaceMatch?.params.spaceId;
  const selected = spaces.find((s) => s.id === selectedId);
  const jobMatch = useMatch("/spaces/:spaceId/jobs/:jobId");
  const openJobId =
    jobMatch?.params.jobId && jobMatch.params.jobId !== "new" ? jobMatch.params.jobId : undefined;

  const isJobInactive = useJobInactivity(me.id, openJobId === "all" ? undefined : openJobId);

  const palette = useRef<ShellPaletteHandle>(null);
  const recordOpen = useRecordSearchOpen();
  const currentItem = useMemo(
    () => routeSearchItem(location.pathname, location.search, selected?.id),
    [location.pathname, location.search, selected?.id],
  );
  useTrackSearchNavigation(currentItem, selected?.id, recordOpen);
  const [helpOpen, setHelpOpen] = useState(false);
  const [newSpaceOpen, setNewSpaceOpen] = useState(false);
  const openNewSpace = useCallback(() => setNewSpaceOpen(true), []);

  // The side columns (v1's frame): what is open, how wide, and the drawer forms of each.
  const frame = useFrameLayout(me.id, { spaceId: selected?.id, pages: useSidebarPages(me.id, selected?.id) });
  const { toggleLeft, toggleRight } = frame;
  const [recentNavigation] = useState(createRecentNavigation);
  const { showRecent } = frame;
  const stepRecent = useCallback(
    (direction: RecentDirection) => {
      showRecent();
      recentNavigation.step(direction);
    },
    [showRecent, recentNavigation],
  );
  const panelSpace = selected ?? (frame.belowMd ? resumeSpace(spaces, me.id) : undefined);
  const layout = useMemo<ShellLayout>(
    () => ({
      panelVisible: frame.leftOpen,
      panelInline: !frame.belowMd,
      panelDrawerOpen: frame.navOpen,
      setPanelDrawerOpen: frame.setNavOpen,
      toggleLeft,
      recentsVisible: frame.rightOpen,
      recentsInline: !frame.belowMd,
      recentsSheetOpen: frame.statsOpen,
      setRecentsSheetOpen: frame.setStatsOpen,
      toggleRight,
    }),
    [
      frame.leftOpen,
      frame.belowMd,
      frame.navOpen,
      frame.setNavOpen,
      frame.rightOpen,
      frame.statsOpen,
      frame.setStatsOpen,
      toggleLeft,
      toggleRight,
    ],
  );

  const { closeNav, closeStats } = frame;
  const recentVisible = frame.page.id === "recents" && (frame.belowMd ? frame.statsOpen : frame.rightOpen);
  const priorView = useRef<
    { path: string; spaceId?: string; recentVisible: boolean; keepRecent: boolean } | undefined
  >(undefined);
  useEffect(() => {
    const path = location.pathname;
    const index = selectedId ? spaceOpenPath(selectedId) : undefined;
    const prior = priorView.current;
    let keepRecent = prior?.keepRecent ?? false;
    if (prior?.path !== path) {
      const switchingSpace =
        prior?.recentVisible &&
        prior.spaceId &&
        prior.spaceId !== selectedId &&
        path === index &&
        !location.search;
      // The space index replaces itself with the remembered main page or the space's home.
      const resuming =
        keepRecent && prior?.spaceId === selectedId && prior?.path === index && navigationType === "REPLACE";
      keepRecent = Boolean(switchingSpace);
      closeNav();
      if (!resuming) closeStats();
      if (keepRecent || recentNavigation.didOpen(path)) showRecent();
    }
    priorView.current = { path, spaceId: selectedId, recentVisible, keepRecent };
  }, [
    location.pathname,
    location.search,
    navigationType,
    selectedId,
    recentVisible,
    closeNav,
    closeStats,
    recentNavigation,
    showRecent,
  ]);

  useEffect(applySavedTheme, []);

  // Only a session the server has ended counts as signed out (ticket #213): a failed request leaves the person signed
  // in and says so, instead of a sign-in page that a reload undoes. The page replaces this one, so Back doesn't return.
  const signOut = useCallback(async () => {
    try {
      await api.postJson("/api/auth/sign-out", {});
    } catch (err) {
      if (!(err instanceof ApiError && err.code === "unauthenticated")) {
        toast({
          title: "Couldn't sign you out",
          body: `${err instanceof Error ? err.message : "Something went wrong."} You're still signed in. Try again.`,
          tone: "error",
        });
        return;
      }
    }
    endSessionHere(stream, queryClient);
    announceSignOut();
    navigate(SIGNED_OUT_PATH, { replace: true });
  }, [api, navigate, queryClient, stream]);

  // `turnpanel://` links that opened the desktop app go to the page they name.
  useEffect(() => {
    let stop = () => {};
    let live = true;
    void onLink((url) => {
      const route = routeFromLink(url);
      if (route) navigate(route);
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    });
    return () => {
      live = false;
      stop();
    };
  }, [navigate]);

  // Cmd/Ctrl+1..9 follow the rail order, with Computer first for admins.
  const quickSpaces = useMemo(() => {
    const arranged = arrange(spaces, railLayout.layout);
    const computer = isAdminRole(me.role) ? spaces.find((space) => space.kind === "super") : undefined;
    return [...(computer ? [computer] : []), ...arranged.rail, ...arranged.more];
  }, [spaces, railLayout.layout, me.role]);
  const archive = useJobArchive();
  // Share the selected space's jobs.list cache for the title bar, including jobs outside the recent list.
  const openSpaceJobs = useTool(
    "jobs.list",
    {},
    { space: selectedId, enabled: Boolean(selectedId && openJobId) },
  );
  const openJobFromList = openJobId ? openSpaceJobs.data?.items.find((j) => j.id === openJobId) : undefined;
  const openArchivedJobs = useTool(
    "jobs.list",
    { includeArchived: true },
    {
      space: selectedId,
      enabled: Boolean(selectedId && openJobId && openSpaceJobs.isSuccess && !openJobFromList),
    },
  );
  const openJob =
    openJobFromList ?? (openJobId ? openArchivedJobs.data?.items.find((j) => j.id === openJobId) : undefined);
  const openJobList = useMemo(() => (openJob ? [openJob] : NO_JOBS), [openJob]);
  // Someone else's waiting job says who it waits for, not "Needs you" (jobs.md §4).
  const waitingOf = useWaitingFor(spaces, openJobList);

  // The browser tab and window title: the organization (not on Personal), the space, TurnPanel, then the open job.
  // It waits for the sign-in methods, which name the organization and say whether this is Personal, so the tab
  // never shows a title without the organization first.
  const methods = useSignInMethods();
  const titleReady = !methods.isPending;
  const organization = titleOrganization(methods.data);
  const openJobTitle = openJob?.title;
  const spaceName = selected?.name ?? (inDirector ? "Director" : undefined);
  useEffect(() => {
    if (titleReady) document.title = windowTitle({ organization, space: spaceName, job: openJobTitle });
  }, [titleReady, organization, spaceName, openJobTitle]);

  // The quick terminal (screens.md section 2, Terminal): members of a regular space only.
  const canHere = useCan(selected);
  const terminalHere = selected?.kind === "regular" && canHere("terminal.open");
  const terminalId = terminalHere ? selected?.id : undefined;
  const openTerminal = useMemo(() => {
    if (!terminalId) return undefined;
    return () => {
      const page = spacePath(terminalId, "terminal");
      // On the Terminal page the same tabs are already showing; on a phone the page is the terminal.
      if (window.location.pathname === page)
        document.querySelector<HTMLElement>("[data-terminal-surface] textarea")?.focus();
      else if (window.matchMedia?.("(max-width: 639px)").matches) navigate(page);
      else drawerControl.toggle();
    };
  }, [terminalId, navigate]);

  const handlers = useMemo<ShortcutHandlers>(() => {
    const h: ShortcutHandlers = {
      palette: () => palette.current?.open("search"),
      quickNav: () => palette.current?.open("go"),
      spaceSearch: () => palette.current?.open("spaces"),
      help: () => setHelpOpen(true),
      toggleLeft: selected ? toggleLeft : undefined,
      toggleRight,
      previousJob: () => stepRecent(-1),
      nextJob: () => stepRecent(1),
      newJob: selected ? () => navigate(`${spacePath(selected.id)}/new`) : undefined,
      settings: selected
        ? () => navigate(spacePath(selected.id, "settings"))
        : inDirector
          ? () => navigate("/settings/director")
          : undefined,
      archiveJob:
        selectedId && openJobId
          ? () =>
              archive.mutate(
                { space: selectedId, jobId: openJobId, restore: false },
                {
                  onError: (error) =>
                    toast({ title: "Couldn't archive the job", body: error.message, tone: "error" }),
                },
              )
          : undefined,
      focusComposer: () => {
        const list = document.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label^="Message"]');
        const visible = [...list].find((el) => !el.closest("[hidden],[inert]"));
        (visible ?? list[0])?.focus();
      },
      stopTurn: () => {
        const list = document.querySelectorAll<HTMLButtonElement>('button[aria-label="Stop"]');
        const visible = [...list].find((el) => !el.closest("[hidden],[inert]"));
        (visible ?? list[0])?.click();
      },
      toggleTerminal: openTerminal,
    };
    quickSpaces.forEach((space, i) => {
      if (i < 9) h[`space${i + 1}` as ShortcutId] = () => navigate(spaceOpenPath(space.id));
    });
    return h;
  }, [
    selected,
    inDirector,
    toggleLeft,
    toggleRight,
    navigate,
    openJobId,
    selectedId,
    archive,
    quickSpaces,
    openTerminal,
    stepRecent,
  ]);
  useShellHotkeys(handlers);

  // The action registry's runner (actions.md section 2): the palette, agents' buttons, links and delivered actions.
  const visible = useVisibleTools();
  const actionEnv = useMemo<ActionEnv>(
    () => ({
      navigate,
      spaceId: selected?.id,
      openNewSpace,
      directorVoice: directorVoice.active ? undefined : directorVoice.start,
      showShortcuts: () => setHelpOpen(true),
      toggleTheme,
      toggleLeft: selected ? toggleLeft : undefined,
      toggleRight,
      toggleTerminal: openTerminal,
      // You can't sign out of your own computer in Personal.
      signOut: here ? undefined : () => void signOut(),
    }),
    [
      directorVoice.start,
      directorVoice.active,
      navigate,
      selected,
      openNewSpace,
      toggleLeft,
      toggleRight,
      openTerminal,
      here,
      signOut,
    ],
  );
  const onActionRun = useCallback(
    (action: AnyAction, _params: Record<string, string>, spaceId?: string) => {
      if (action.id === "settings.open" || action.id === "spaces.settings") return;
      recordOpen({ items: [{ type: "action", id: action.id, spaceId }] });
    },
    [recordOpen],
  );
  const actions = useActionsApi({ env: actionEnv, me, spaces, visible, onRun: onActionRun });
  useActionDelivery(me.id, actions);
  useActionLinks(actions);

  const renderRail = ({ drawer, onNavigate }: { drawer: boolean; onNavigate?: () => void }) => (
    <ConnectedRail
      spaces={spaces}
      layout={railLayout.layout}
      onLayoutChange={railLayout.setLayout}
      selectedId={drawer ? panelSpace?.id : selectedId}
      me={me}
      onSearch={() => {
        closeNav();
        palette.current?.open("spaces");
      }}
      onSignOut={here ? undefined : () => void signOut()}
      onNavigate={onNavigate}
      onNewSpace={canHere("spaces.create") ? openNewSpace : undefined}
    />
  );

  const [, setShortcutVersion] = useState(0);
  useEffect(() => {
    const changed = () => setShortcutVersion((version) => version + 1);
    window.addEventListener(SHORTCUTS_CHANGED, changed);
    return () => window.removeEventListener(SHORTCUTS_CHANGED, changed);
  }, []);

  const sidebarLabel = frame.leftOpen ? "Hide sidebar" : "Show sidebar";
  const searchHint = shortcutHint("palette");
  const recentJobsHint = shortcutHint("toggleRight");
  const recentsOpenNow = layout.recentsInline ? layout.recentsVisible : layout.recentsSheetOpen;

  return (
    <RecentNavigationContext.Provider value={recentNavigation}>
      <ShellLayoutContext.Provider value={layout}>
        <ActionsProvider value={actions}>
          <NewSpaceContext.Provider value={openNewSpace}>
            <div className="signed-in-shell fixed inset-0 flex flex-col">
              <ForwardRestorer />
              <NotificationsListener />
              <TitleBar
                nav={
                  <>
                    <DirectorVoiceButton />
                    {
                      // Below md the title bar opens the drawer, including on pages outside a space.
                      frame.belowMd ? (
                        <IconButton
                          label={frame.navOpen ? "Close navigation" : "Open navigation"}
                          aria-expanded={frame.navOpen}
                          data-nav-toggle=""
                          className="size-8 rounded-sm"
                          onClick={() => {
                            frame.setStatsOpen(false);
                            frame.setNavOpen((o) => !o);
                          }}
                        >
                          <Bars3Icon aria-hidden="true" className="size-5" />
                        </IconButton>
                      ) : selected ? (
                        <Tip label={sidebarLabel} side="bottom">
                          <IconButton
                            label={sidebarLabel}
                            aria-expanded={frame.leftOpen}
                            className="size-8 shrink-0 rounded-sm"
                            onClick={toggleLeft}
                          >
                            <svg
                              aria-hidden="true"
                              className="size-5"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.8"
                            >
                              <rect x="2.5" y="4" width="19" height="16" rx="3" />
                              <path d="M9 4v16" />
                              {frame.leftOpen && (
                                <path
                                  fill="currentColor"
                                  stroke="none"
                                  opacity=".3"
                                  d="M3 7q0-2.5 2.5-2.5H9v15H5.5Q3 19.5 3 17Z"
                                />
                              )}
                            </svg>
                          </IconButton>
                        </Tip>
                      ) : null
                    }
                  </>
                }
                spaceName={selected?.name ?? (inDirector ? "Director" : undefined)}
                openJob={openJob}
                openJobWaiting={openJob ? waitingOf(openJob) : undefined}
                searchHint={searchHint}
                onSearch={() => palette.current?.open("search")}
                recentsToggle={
                  <Tip
                    label={recentJobsHint ? `Recent jobs (${recentJobsHint})` : "Recent jobs"}
                    side="bottom"
                  >
                    <IconButton
                      label={recentsOpenNow ? "Hide recent jobs" : "Show recent jobs"}
                      aria-expanded={recentsOpenNow}
                      data-recents-toggle=""
                      className="size-8 rounded-sm"
                      onClick={() => {
                        frame.setNavOpen(false);
                        toggleRight();
                      }}
                    >
                      <ClockIcon aria-hidden="true" className="size-5" />
                    </IconButton>
                  </Tip>
                }
              />

              <Frame
                layout={frame}
                renderRail={renderRail}
                renderPanel={
                  panelSpace
                    ? ({ onNavigate }) => (
                        <SpacePanel
                          space={panelSpace}
                          onNavigate={onNavigate}
                          isJobInactive={isJobInactive}
                        />
                      )
                    : frame.belowMd
                      ? ({ onNavigate }) => (
                          <div className="p-4">
                            <NoSpaces
                              compact
                              onCreate={
                                canHere("spaces.create")
                                  ? () => {
                                      onNavigate?.();
                                      openNewSpace();
                                    }
                                  : undefined
                              }
                            />
                          </div>
                        )
                      : null
                }
                panelStyle={panelSpace ? splashStyle(swatchFor(panelSpace.id)) : undefined}
                renderRecents={(slot) => <RecentsSidebar spaces={spaces} spaceId={selected?.id} {...slot} />}
                notice={<UpdateNotices space={selected} />}
              >
                <Outlet context={{ spaces }} />
              </Frame>

              <ShellPalette
                key={me.id}
                ref={palette}
                spaces={spaces}
                quickSpaces={quickSpaces}
                selected={selected}
                me={me}
                actions={actions}
                visible={visible}
                terminalAllowed={terminalHere}
                currentItem={currentItem}
                openJobId={openJobId}
                workdir={openJob?.workdir}
                pathname={location.pathname}
                search={location.search}
                recordOpen={recordOpen}
              />
              {helpOpen ? (
                <Suspense fallback={null}>
                  <ShortcutsSheet open={helpOpen} onOpenChange={setHelpOpen} />
                </Suspense>
              ) : null}
              {newSpaceOpen ? (
                <Suspense fallback={null}>
                  <NewSpaceDialog open={newSpaceOpen} onOpenChange={setNewSpaceOpen} />
                </Suspense>
              ) : null}
              <Walkthrough layout={frame} />
            </div>
          </NewSpaceContext.Provider>
        </ActionsProvider>
      </ShellLayoutContext.Provider>
    </RecentNavigationContext.Provider>
  );
}

/** Who asked for a delivered action, for the line the window shows. */
const ASKER: Record<ActionRunEvent["from"]["caller"], string> = {
  job: "a job",
  run: "an automation",
  app: "an app",
  key: "a program",
  session: "another window",
  director: "your Director",
};

/**
 * Does what a job, program or app asked through `actions.run` (actions.md section 4), in a window that is showing;
 * a hidden one leaves it to the person's other windows.
 */
function useActionDelivery(personId: string, actions: ActionsApi) {
  useStreamTopic(`actions:${personId}`, undefined, (event) => {
    const parsed = actionRunEvent.safeParse(event);
    if (!parsed.success || document.visibilityState === "hidden") return;
    const { id, params, from } = parsed.data;
    const verdict = actions.run(id, params, "agent");
    if (verdict.ok) toast(`Opened by ${ASKER[from.caller]}: ${verdict.action.label}`);
    else
      toast({ title: `Couldn't do what ${ASKER[from.caller]} asked`, body: verdict.reason, tone: "error" });
  });
}

/** `/?action=<id>&…`, an action's link (actions.md section 2): runs it once, then drops it from the address. */
function useActionLinks(actions: ActionsApi) {
  const location = useLocation();
  const navigate = useNavigate();
  const handled = useRef<string | null>(null);
  useEffect(() => {
    const asked = actionFromSearch(new URLSearchParams(location.search));
    if (!asked) {
      handled.current = null;
      return;
    }
    // Home passes the address on to the first space, so the same link is seen twice: run it once.
    if (handled.current === location.search) return;
    handled.current = location.search;
    navigate({ search: "" }, { replace: true });
    const verdict = actions.run(asked.id, asked.params);
    if (!verdict.ok) toast({ title: "Couldn't open that link", body: verdict.reason, tone: "error" });
  }, [location.search, navigate, actions]);
}

/** Loads who is signed in and which spaces they reach, then shows the frame. */
export function ShellGate() {
  const api = useApi();
  const navigate = useNavigate();
  const session = useSession({ reconnect: true });
  const spaces = useTool(
    "spaces.list",
    {},
    {
      enabled: Boolean(session.data),
      refetchInterval: ({ state }) => (state.status === "error" && !state.data ? 3000 : 15_000),
    },
  );
  const location = useLocation();

  const signedOut = session.isSuccess && session.data === null;
  // Personal on this computer is simply in: ask for the owner's session before showing the sign-in page.
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    if (!signedOut) return;
    let live = true;
    void signInHere(api).then((outcome) => {
      if (!live || outcome === "reloading") return;
      // Not set up yet: the wizard first, which asks for the session by itself.
      if (!outcome.ok && outcome.code === SETUP_FIRST) void navigate("/setup", { replace: true });
      else setEntering(false);
    });
    return () => {
      live = false;
    };
  }, [signedOut, api, navigate]);

  if (session.isPending || (signedOut && entering)) return <FrameSkeleton />;
  if (session.isError && !session.data) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-frame p-4">
        <div role="status" className="max-w-sm rounded-lg bg-sheet p-6">
          <h1 className="font-display text-h3 font-semibold">Reconnecting to TurnPanel</h1>
          <p className="mt-2 text-body text-ink-muted">
            This page will reopen automatically when the server responds.
          </p>
          <button
            type="button"
            className="link mt-4 text-ui"
            onClick={() => void session.refetch()}
            disabled={session.isFetching}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }
  if (!session.data) {
    return (
      <Navigate to={`/sign-in?next=${encodeURIComponent(location.pathname + location.search)}`} replace />
    );
  }
  if (spaces.isPending) return <FrameSkeleton />;
  if (!spaces.data) {
    return (
      <div className="fixed inset-0 flex items-center justify-center bg-frame p-4">
        <div role="alert" className="max-w-sm rounded-lg bg-sheet p-6">
          <h1 className="font-display text-h3 font-semibold">Couldn't load your spaces</h1>
          <p className="mt-2 text-body text-ink-muted">{spaces.error?.message}</p>
        </div>
      </div>
    );
  }
  return <Shell spaces={spaces.data.items} me={session.data} />;
}

/** Same geometry as the loaded frame, with bones where the data goes. */
function FrameSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Loading TurnPanel"
      className="fixed inset-0 flex flex-col bg-frame"
    >
      <div className="h-10 bg-rail" />
      <div className="flex min-h-0 flex-1">
        <div className="hidden w-[72px] flex-col items-center gap-2 rounded-b-lg bg-rail py-2 sm:flex">
          {[0, 1, 2, 3].map((i) => (
            <span key={i} className="skeleton size-10 rounded-sm" />
          ))}
        </div>
        <div className="mb-2 mr-2 flex-1 rounded-lg bg-sheet max-sm:m-0" />
      </div>
    </div>
  );
}

/**
 * `/` goes to the space the person was last in, in this browser (screens.md section 2, "Coming back"), else the
 * first space. An owner or admin in the middle of setting up (screens.md section 3.3: some page recorded, not finished)
 * is taken back to `/setup`, which resumes at the page they left; so is one with no space who hasn't finished. With
 * no space and nothing to resume, `NoSpaces` says what to do.
 */
export function Home() {
  const { spaces } = useShellSpaces();
  const session = useSession();
  const me = session.data;
  const first = resumeSpace(spaces, me?.id);
  const admin = me ? isAdminRole(me.role) : false;
  const onboarding = useOnboarding(admin);
  const openNewSpace = useOpenNewSpace();
  if (session.isPending || (admin && onboarding.isPending))
    return (
      <Sheet label="Loading">
        <PageSkeleton label="Loading" />
      </Sheet>
    );
  const data = onboarding.data;
  // Finished here a moment ago counts too, while the server's answer is on its way.
  const open = admin && data && !data.finishedAt && readMarks().done !== "done";
  if (open && (!first || Object.keys(data.steps).length > 0)) return <Navigate to="/setup" replace />;
  if (first) return <Navigate to={spaceOpenPath(first.id)} replace />;
  return (
    <Sheet label="No spaces">
      <div className="mx-auto flex max-w-[72ch] flex-col gap-3 px-4 py-6 sm:px-6">
        <NoSpaces onCreate={admin && openNewSpace ? openNewSpace : undefined} />
      </div>
    </Sheet>
  );
}
