import {
  ArchiveBoxIcon,
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowRightIcon,
  ArrowRightStartOnRectangleIcon,
  ArrowTopRightOnSquareIcon,
  BriefcaseIcon,
  ChevronRightIcon,
  DocumentDuplicateIcon,
  HomeIcon,
  PencilSquareIcon,
  QueueListIcon,
  Squares2X2Icon,
  TrashIcon,
  UserIcon,
  ViewColumnsIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { actionLink, findAction, type Job, type Space } from "@turnpanel/api";
import {
  Fragment,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { effectiveSpaceRole, roleAllows, useCan, useVisibleTools } from "../api/capabilities";
import { useApi, useRailMarkers, useTool, useToolMutation } from "../api/hooks";
import { type Me, useSession } from "../auth/session";
import { useSignInMethods } from "../auth/turnpanel";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { Check } from "../design/controls";
import { toast } from "../design/toast";
import { AnimatePresence } from "../motion";
import { useRailLayout } from "../rail/useRailLayout";
import { personKey, usePersisted } from "../shell/persist";
import { ConfirmDelete } from "../sidebar/ConfirmDelete";
import { JobEngineLine, JobLeadingEmoji, JobRow } from "../sidebar/JobRow";
import { PanelEmpty, PanelSectionHeader, SectionBody, WindowMore } from "../sidebar/Section";
import { SpaceSelector } from "../sidebar/SpaceSelector";
import "../sidebar/sidebar.css";
import { useHomeApp } from "../apps/home";
import { useAppsLive } from "../apps/live";
import type { TransferMode } from "../apps/TransferAppDialog";

const TransferAppDialog = lazy(() =>
  import("../apps/TransferAppDialog").then((m) => ({ default: m.TransferAppDialog })),
);

import { reloadApp } from "../apps/warm";
import { clearComposerDraft, newJobDraftKey } from "../composer/drafts";
import { backgroundWait, waitLabel } from "../jobs/background";
import { useJobPages, usePinnedJobs } from "../jobs/job-pages";
import { forgetNewJobChoice, useNewJobChoice, useNewJobDraft } from "../jobs/new-job-draft";
import { orderJobs, waitingFor } from "../jobs/status";
import { SpacePresenceLine } from "../people/PresenceViews";
import { useJobOwners } from "../people/useJobOwners";
import { useSpaceViewer } from "../people/useWaitingFor";
import { usePortsList } from "../ports/usePorts";
import { useSidebarApps } from "../recents/app-pages";
import { useOpenNewSpace } from "../shell/context";
import { ChildElbow } from "../sidebar/ChildElbow";
import { splitPinned, useJobPins } from "../sidebar/pins";
import {
  groupByApp,
  hasActiveDescendant,
  INDENT_CAP,
  isHarnessAgent,
  latchOnActivity,
  partitionJobs,
  pruneExpanded,
  resolveExpanded,
} from "../sidebar/tree";
import { useJobActions } from "../sidebar/useJobActions";
import { useSpaceMenu } from "../sidebar/useSpaceMenu";
import { useWindowedRows } from "../sidebar/windowed";
import { SpaceAppGrid } from "./SpaceAppGrid";
import { SpaceInviteButton, useCanInviteToSpace } from "./SpaceInvite";
import { spacePath } from "./sections";
import { VmActions, VmDot } from "./vm";
import { settingsSectionList } from "./workspace-pages";

/** A stable empty list, so the job memos don't recompute on every render with no apps. */
const NO_JOBS: Job[] = [];

type Accordion = "jobs" | "archived" | null;
interface PanelState {
  /** Exactly one of Jobs and Archived is open, or none. */
  open: Accordion;
  appsOpen: boolean;
  showArchived: boolean;
  /** Only the person's own jobs in Jobs and Archived. Never offered in Personal, where every job is theirs. */
  mineOnly: boolean;
}
const DEFAULT_STATE: PanelState = { open: "jobs", appsOpen: true, showArchived: false, mineOnly: false };

interface SpacePanelProps {
  space: Space;
  onNavigate?: () => void;
  isJobInactive?: (job: Job) => boolean;
}

/**
 * The space's own navigation (screens.md section 2), laid out as v1's agent panel: the space selector on top,
 * then Apps (open on its own, capped beside an open body) and an accordion where one of Jobs and Archived
 * is open and takes the column's free height with the fold motion, then the space's other pages as
 * rows, and a footer with the round New job button. Which sections are folded is remembered per person in this
 * browser. Fills its parent: the frame sets the column's width.
 */
export function SpacePanel(props: SpacePanelProps) {
  // What was folded is kept per person, so the panel waits to know who is signed in (the frame has it cached).
  const me = useSession().data;
  if (!me) return <div aria-busy="true" className="h-full w-full bg-frame" />;
  return <Panel me={me} {...props} />;
}

function Panel({ space, me, onNavigate, isJobInactive }: SpacePanelProps & { me: Me }) {
  const visible = useVisibleTools();
  const can = useCan(space);
  const navigate = useNavigate();
  const openNewSpace = useOpenNewSpace();
  const client = useQueryClient();
  const { pathname } = useLocation();
  const markers = useRailMarkers();
  const { layout, setLayout } = useRailLayout();
  const spacesQuery = useTool("spaces.list", {});
  const spaces = spacesQuery.data?.items ?? [space];

  const [state, setState] = usePersisted<PanelState>(personKey(me.id, "panelSections.v2"), DEFAULT_STATE);
  const current: PanelState = {
    ...DEFAULT_STATE,
    ...state,
    open: state.open === "archived" || state.open === null ? state.open : "jobs",
  };
  const toggleAccordion = (section: Exclude<Accordion, null>) =>
    setState({ ...current, open: current.open === section ? null : section });

  // Asked only once the server has said this isn't Personal, so the toggle never flashes there.
  const methods = useSignInMethods();
  const offerMine = methods.isSuccess && methods.data?.personal !== true;
  // The organization's name opens its settings for whoever Settings shows that section to (admins); for anyone else
  // the page would land elsewhere, so the name stays plain text.
  const seesOrganization = settingsSectionList(me.role, false, methods.data?.personal === true).some(
    (s) => s.id === "organization",
  );
  const settingsOpen = findAction("settings.open");
  const organizationTo =
    seesOrganization && settingsOpen ? actionLink(settingsOpen, { section: "organization" }) : undefined;
  const mineOnly = offerMine && current.mineOnly;
  const shown = useCallback((j: Job) => !mineOnly || j.ownerId === me.id, [mineOnly, me.id]);

  const apps = useTool("apps.list", {}, { space: space.id });
  useAppsLive(space.id);
  const harnesses = useTool("harnesses.list", {}, { space: space.id, staleTime: 5 * 60_000 });
  const compactable = useMemo(
    () => new Set((harnesses.data?.items ?? []).filter((h) => h.capabilities.compaction).map((h) => h.id)),
    [harnesses.data],
  );

  const home = spacePath(space.id);
  const newJobPath = `${home}/new`;
  const openJobId = pathname.startsWith(`${home}/`)
    ? pathname.slice(home.length + 1).split("/")[0]
    : undefined;
  const draftOpen = pathname === newJobPath;
  const newJobChoice = useNewJobChoice(space.id);
  // An unsent new-job draft keeps its row after the page is left, so what was typed is never out of sight.
  const newJobDraft = useNewJobDraft(space.id);
  const showDraftRow = draftOpen || newJobDraft !== null;
  const actions = useJobActions(space.id, openJobId && openJobId !== "new" ? openJobId : undefined);
  const { pins, isPinned, setPinned } = useJobPins(space.id);
  const pin = useCallback((job: Job, pinned: boolean) => setPinned(job.id, pinned), [setPinned]);

  // Jobs started from another job hang under it, the background agents a harness ran by itself the same as helpers. A harness's other background processes (Job.tasks) are never listed here; the job's
  // own Background tasks panel shows them. What is at the top is the person's pins in the order they were pinned, then live work, then recent.
  // Jobs an installed app started are listed under that app instead (appJobs); the rest stay in Jobs.
  const appItems = useMemo(
    () => (apps.data?.items ?? []).filter((a) => a.status === "installed" && a.enabled),
    [apps.data],
  );
  const installedAppIds = useMemo(() => new Set(appItems.map((a) => a.id)), [appItems]);
  // Each list is paged on its own and filtered by the server before it pages (jobs.md section 3), so an app that
  // starts many jobs never takes the Jobs section's room: Jobs asks for everything but those apps' work, the
  // Apps region for only theirs, and Archived for archived jobs alone. Each loads its next page as it is scrolled.
  const listedAppIds = useMemo(() => [...installedAppIds].sort(), [installedAppIds]);
  const owner = mineOnly ? { ownerId: me.id } : {};
  // Until the apps are known the app jobs can't be told apart, so Jobs waits for them; a read that fails, even once
  // while it is retried, leaves none out rather than holding the list back.
  const appsKnown = apps.isSuccess || apps.isError || apps.failureCount > 0;
  const regularJobs = useJobPages(
    { excludeAppIds: listedAppIds, ...owner },
    { space: space.id, enabled: appsKnown },
  );
  const appJobPages = useJobPages(
    { appIds: listedAppIds, includeArchived: current.showArchived, ...owner },
    { space: space.id, enabled: listedAppIds.length > 0 },
  );
  const archivedJobs = useJobPages(
    { archivedOnly: true, excludeAppIds: listedAppIds, ...owner },
    { space: space.id, enabled: appsKnown && current.showArchived },
  );
  // Pins show whatever page their job would be on: they are read by id, with the Jobs section's own filters.
  const pinnedJobs = usePinnedJobs(
    pins,
    { excludeAppIds: listedAppIds, ...owner },
    { space: space.id, enabled: appsKnown },
  );
  const listedApps = listedAppIds.length > 0 ? appJobPages.items : NO_JOBS;
  // The live jobs of both lists, for the tree and live state: a job under one of the person's own can be an app's.
  // The server's lists don't overlap, but one can be refetching across an app's install or removal, so a job is
  // taken once, by id.
  const liveItems = useMemo(() => {
    const seen = new Set<string>();
    return [...regularJobs.items, ...listedApps, ...pinnedJobs].filter((j) => {
      if (j.archivedAt || seen.has(j.id)) return false;
      seen.add(j.id);
      return true;
    });
  }, [regularJobs.items, listedApps, pinnedJobs]);
  const ports = usePortsList(
    space.id,
    can("ports.list") && Boolean(isJobInactive && liveItems.some(isJobInactive)),
  );
  const jobsWithServices = useMemo(
    () => new Set(ports.data?.listening?.map((port) => port.jobId)),
    [ports.data],
  );
  const { jobItems, pinnedCount, childrenByParent, liveAppJobs } = useMemo(() => {
    const live = liveItems.filter(shown);
    const { topLevel, childrenByParent: children } = partitionJobs(live);
    for (const [parent, list] of children) children.set(parent, orderJobs(list));
    const { rest, byApp } = groupByApp(orderJobs(topLevel), installedAppIds);
    // Two sections: the pins, then everything else newest activity first, so a new or busy job leads the regular
    // rows and never lands among the pins (jobs.md section 3, "Pins").
    const { pinned, rest: regular } = splitPinned(rest, pins);
    return {
      jobItems: [...pinned, ...regular],
      pinnedCount: pinned.length,
      childrenByParent: children,
      liveAppJobs: byApp,
    };
  }, [liveItems, shown, installedAppIds, pins]);

  // Which parents are open: the person's own choice wins; otherwise only while something under them is live.
  const [manualOpen, setManualOpen] = usePersisted<Record<string, boolean>>(personKey(me.id, "jobTree"), {});
  const forcedOpen = useMemo(() => {
    const ids = new Set<string>();
    for (const parent of childrenByParent.keys())
      if (hasActiveDescendant(parent, childrenByParent)) ids.add(parent);
    return ids;
  }, [childrenByParent]);
  const prevForced = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const before = prevForced.current;
    prevForced.current = forcedOpen;
    setManualOpen((map) => latchOnActivity(map, forcedOpen, before));
  }, [forcedOpen, setManualOpen]);
  useEffect(() => {
    if (!regularJobs.isSuccess) return;
    const parents = new Set(childrenByParent.keys());
    setManualOpen((map) => pruneExpanded(map, parents));
  }, [regularJobs.isSuccess, childrenByParent, setManualOpen]);
  const toggleOpen = useCallback(
    (id: string, open: boolean) => setManualOpen((map) => ({ ...map, [id]: !open })),
    [setManualOpen],
  );
  // Archived app jobs follow the Show archived toggle: they list under their app after its live jobs, and
  // leave the Archived section, so a job is never in two places.
  const { archivedItems, archivedAppJobs } = useMemo(() => {
    const byRecent = (list: Job[]) =>
      list.filter((j) => j.archivedAt && shown(j)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const { rest } = groupByApp(byRecent(archivedJobs.items), installedAppIds);
    const { byApp } = groupByApp(current.showArchived ? byRecent(listedApps) : [], installedAppIds);
    return { archivedItems: rest, archivedAppJobs: byApp };
  }, [archivedJobs.items, listedApps, current.showArchived, shown, installedAppIds]);
  const appJobs = useMemo(() => {
    const merged = new Map<string, Job[]>();
    for (const id of installedAppIds) {
      const list = [
        ...(liveAppJobs.get(id) ?? []),
        ...(current.showArchived ? (archivedAppJobs.get(id) ?? []) : []),
      ];
      if (list.length > 0) merged.set(id, list);
    }
    return merged;
  }, [installedAppIds, liveAppJobs, archivedAppJobs, current.showArchived]);
  // Which apps have their jobs folded away: remembered per person in this browser, open by default.
  const [appJobsOpen, setAppJobsOpen] = usePersisted<Record<string, boolean>>(
    personKey(me.id, "appJobs"),
    {},
  );

  const jobsWindow = useWindowedRows(jobItems, {
    resetKey: space.id,
    ensureIndex: jobItems.findIndex((j) => j.id === openJobId),
    more: regularJobs.more,
  });
  const archivedWindow = useWindowedRows(archivedItems, { resetKey: space.id, more: archivedJobs.more });
  const ownerOf = useJobOwners(space.id);
  const viewer = useSpaceViewer(space);
  const canInvite = useCanInviteToSpace(space);
  const canRename = can("jobs.rename");
  const canArchive = can("jobs.archive");
  const canRemove = can("jobs.delete");
  const canCompact = can("jobs.compact");
  const can2 = useMemo(
    () => ({ rename: canRename, archive: canArchive, remove: canRemove, compact: canCompact }),
    [canRename, canArchive, canRemove, canCompact],
  );

  // The row the new job page stands for while the job is being written, and after it is left while anything unsent
  // is in its composer; it sits at the top of the regular rows.
  const draftLabel = newJobDraft || "New job";
  const draftRow = (
    <div
      data-new-job-row=""
      className={`sidebar-chat-row sidebar-job-row group relative flex h-11 shrink-0 items-center rounded-sm pl-3 transition-colors duration-100 ${
        draftOpen ? "panel-row-active text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
      }`}
    >
      <div className="flex h-full w-[35px] shrink-0 items-center justify-center">
        <JobLeadingEmoji emoji={null} />
      </div>
      <Link
        to={newJobPath}
        onClick={onNavigate}
        aria-current={draftOpen ? "page" : undefined}
        aria-label={newJobDraft === null ? undefined : `New job draft: ${draftLabel}`}
        className={`flex h-full min-w-0 grow flex-col justify-center gap-0.5 pl-1 text-left text-ui ${draftOpen ? "pr-2" : "pr-6"}`}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {newJobDraft !== null && !draftOpen ? (
            <span className="shrink-0 rounded-xs bg-well px-1 text-micro leading-4 text-ink-subtle">
              Draft
            </span>
          ) : null}
          <span className="block min-w-0 truncate">{draftLabel}</span>
        </span>
        {newJobChoice ? <JobEngineLine job={{ spaceId: space.id, ...newJobChoice }} /> : null}
      </Link>
      {newJobDraft !== null && !draftOpen ? (
        <div className="pointer-events-none absolute inset-y-0 right-0.5 flex items-center group-hover:pointer-events-auto group-has-[:focus-visible]:pointer-events-auto">
          <button
            type="button"
            title="Discard draft"
            aria-label="Discard new job draft"
            onClick={(e) => {
              e.stopPropagation();
              clearComposerDraft(newJobDraftKey(space.id));
              forgetNewJobChoice(space.id);
            }}
            className="rounded-sm p-1 text-ink-muted opacity-0 transition-opacity duration-100 group-hover:opacity-50 group-has-[:focus-visible]:opacity-50 hover:bg-wash hover:text-ink hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-primary/40 focus-visible:outline-none coarse:p-2"
          >
            <XMarkIcon className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );

  /** One job and what hangs under it. Only a top-level row in Jobs can be pinned. */
  const renderJob = (job: Job, depth: number, pinnable = false): ReactNode => {
    const children = childrenByParent.get(job.id) ?? [];
    // Waiting in the background (jobs.md section 3): the row doesn't look done while its harness still works.
    const waitingOn =
      waitLabel(backgroundWait(job, job.tasks ?? [], children.filter(isHarnessAgent))) || undefined;
    const total = children.length;
    const open = total > 0 && resolveExpanded({ forced: forcedOpen.has(job.id), manual: manualOpen[job.id] });
    const row = (
      <JobRow
        key={job.id}
        job={job}
        to={`${home}/${job.id}`}
        spaceName={space.name}
        active={job.id === openJobId}
        actions={actions}
        can={can2}
        compactable={compactable.has(job.harness)}
        error={actions.errors[job.id]}
        onNavigate={onNavigate}
        owner={ownerOf(job)}
        waiting={waitingFor(job, viewer, ownerOf(job)?.name)}
        pinned={pinnable && isPinned(job.id)}
        onPin={pinnable ? pin : undefined}
        waitingOn={waitingOn}
        inactive={
          isJobInactive?.(job) === true &&
          !ports.isLoading &&
          !forcedOpen.has(job.id) &&
          !jobsWithServices.has(job.id)
        }
        disclosure={
          total > 0
            ? { expanded: open, childCount: total, onToggle: () => toggleOpen(job.id, open) }
            : undefined
        }
      />
    );
    if (!open) return <Fragment key={job.id}>{row}</Fragment>;
    const indented = depth < INDENT_CAP;
    return (
      <Fragment key={job.id}>
        {row}
        {/* biome-ignore lint/a11y/useSemanticElements: a group of child rows, not a form fieldset */}
        <div
          role="group"
          aria-label={`Jobs and activity under ${job.title}`}
          data-job-group={job.id}
          className="flex flex-col"
        >
          {children.map((child, i) =>
            indented ? (
              <div key={child.id} className="relative min-w-0 pb-0.5 pl-5">
                {renderJob(child, depth + 1)}
                <ChildElbow
                  last={i === children.length - 1}
                  hasChildren={(childrenByParent.get(child.id)?.length ?? 0) > 0}
                />
              </div>
            ) : (
              <div key={child.id} className="min-w-0 pb-0.5">
                {renderJob(child, depth)}
              </div>
            ),
          )}
        </div>
      </Fragment>
    );
  };

  // Spaces: rename inline in the picker (spaces.update), create from the picker's header.
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // The sandbox is changing state: its buttons stay in view on the header.
  const [vmBusy, setVmBusy] = useState(false);
  const api = useApi();
  const renameSpace = useCallback(
    (target: Space, name: string) => {
      client.setQueriesData<{ items: Space[] }>({ queryKey: ["tool", "spaces.list"] }, (data) =>
        data ? { ...data, items: data.items.map((s) => (s.id === target.id ? { ...s, name } : s)) } : data,
      );
      api
        .callTool("spaces.update", { name }, { space: target.id })
        .catch((e: unknown) =>
          toast({
            title: "Couldn't rename the space",
            body: e instanceof Error ? e.message : String(e),
            tone: "error",
          }),
        )
        .finally(() => void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] }));
    },
    [api, client],
  );

  const isAdminOf = useCallback((s: Space) => effectiveSpaceRole(me, s) === "admin", [me]);
  const terminalIn = useCallback(
    (s: Space) => s.kind === "regular" && roleAllows("act", me, s) && (visible?.has("terminal.open") ?? true),
    [me, visible],
  );
  const spaceMenu = useSpaceMenu({
    canAdmin: isAdminOf,
    canTerminal: terminalIn,
    onRename: (s) => setRenamingId(s.id),
    onNavigate,
  });

  const [uninstalling, setUninstalling] = useState<{ id: string; name: string } | null>(null);
  const [transferring, setTransferring] = useState<{
    app: { id: string; name: string };
    mode: TransferMode;
  } | null>(null);
  const [removeAppFiles, setRemoveAppFiles] = useState(false);
  const uninstall = useToolMutation("apps.uninstall", {
    space: space.id,
    // Uninstalling clears the app as anyone's Home app on the server, so the marker is read again too.
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "apps.list", space.id] });
      void client.invalidateQueries({ queryKey: ["tool", "apps.home", space.id] });
    },
    onError: (e) => toast({ title: "Couldn't uninstall the app", body: e.message, tone: "error" }),
  });

  const sidebarApps = useSidebarApps(me.id, space.id);
  const homeApp = useHomeApp(space.id);
  const appMenu =
    (app: { id: string; name: string }) =>
    (close: () => void): ContextMenuNodes => [
      {
        kind: "action",
        id: "open",
        label: "Open",
        icon: ArrowTopRightOnSquareIcon,
        onSelect: () => {
          close();
          navigate(`/spaces/${space.id}/apps/${app.id}`);
          onNavigate?.();
        },
      },
      {
        kind: "action",
        id: "manage",
        label: "Manage",
        icon: Squares2X2Icon,
        onSelect: () => {
          close();
          navigate(spacePath(space.id, "apps"));
          onNavigate?.();
        },
      },
      {
        // Opens it afresh wherever it is open, kept warm or not: page and right sidebar alike.
        kind: "action",
        id: "reload",
        label: "Reload",
        icon: ArrowPathIcon,
        onSelect: () => {
          close();
          reloadApp(space.id, app.id);
        },
      },
      { kind: "separator" },
      homeApp.isHome(app.id)
        ? {
            kind: "action",
            id: "home-remove",
            label: "Remove as Home app",
            icon: HomeIcon,
            onSelect: () => {
              close();
              homeApp.setHome(null);
            },
          }
        : {
            kind: "action",
            id: "home-set",
            label: "Set as Home app",
            icon: HomeIcon,
            onSelect: () => {
              close();
              homeApp.setHome(app.id);
            },
          },
      sidebarApps.has(app.id)
        ? {
            kind: "action",
            id: "sidebar-remove",
            label: "Remove from right sidebar",
            icon: ViewColumnsIcon,
            onSelect: () => {
              close();
              sidebarApps.remove(app.id);
            },
          }
        : {
            kind: "action",
            id: "sidebar-add",
            label: "Show in right sidebar",
            icon: ViewColumnsIcon,
            onSelect: () => {
              close();
              sidebarApps.add(app.id);
            },
          },
      sidebarApps.has(app.id) &&
        sidebarApps.ids.indexOf(app.id) > 0 && {
          kind: "action",
          id: "sidebar-left",
          label: "Move left in right sidebar",
          icon: ArrowLeftIcon,
          onSelect: () => {
            close();
            sidebarApps.move(app.id, -1);
          },
        },
      sidebarApps.has(app.id) &&
        sidebarApps.ids.indexOf(app.id) < sidebarApps.ids.length - 1 && {
          kind: "action",
          id: "sidebar-right",
          label: "Move right in right sidebar",
          icon: ArrowRightIcon,
          onSelect: () => {
            close();
            sidebarApps.move(app.id, 1);
          },
        },
      { kind: "separator" },
      {
        kind: "action",
        id: "copy-to-space",
        label: "Copy to space…",
        icon: DocumentDuplicateIcon,
        onSelect: () => {
          close();
          setTransferring({ app, mode: "copy" });
        },
      },
      can("apps.move") && {
        kind: "action",
        id: "move-to-space",
        label: "Move to space…",
        icon: ArrowRightStartOnRectangleIcon,
        onSelect: () => {
          close();
          setTransferring({ app, mode: "move" });
        },
      },
      can("apps.uninstall") && { kind: "separator" },
      can("apps.uninstall") && {
        kind: "action",
        id: "uninstall",
        label: "Uninstall",
        icon: TrashIcon,
        tone: "danger",
        onSelect: () => {
          close();
          setUninstalling(app);
        },
      },
    ];

  // Switching space starts on Jobs, as v1 does on every visit to a space.
  useEffect(() => {
    setRenamingId(null);
  }, [space.id]);

  const newJob = () => {
    navigate(newJobPath);
    onNavigate?.();
  };
  const jobsBodyId = `jobs-body-${space.id}`;
  const archivedBodyId = `archived-body-${space.id}`;
  const waiting =
    jobItems.filter((j: Job) => j.status === "waiting").length +
    [...liveAppJobs.values()].flat().filter((j: Job) => j.status === "waiting").length;
  const showArchivedSection = current.showArchived;

  return (
    <nav
      aria-label={`${space.name} panel`}
      className="flex h-full min-h-0 w-full flex-col bg-transparent py-2 pr-2 pl-0 max-md:bg-frame max-md:p-2"
    >
      <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-line bg-frame/92 px-2 pt-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] max-md:rounded-none max-md:border-0 max-md:bg-transparent max-md:p-0 max-md:shadow-none">
        <SpaceSelector
          space={space}
          spaces={spaces}
          markers={markers}
          layout={layout}
          onLayoutChange={setLayout}
          canCreate={can("spaces.create")}
          menu={spaceMenu}
          renamingId={renamingId}
          onRenamingChange={setRenamingId}
          onRename={renameSpace}
          onNewSpace={() => (openNewSpace ? openNewSpace() : navigate("/setup/first-space"))}
          onNewJobIn={(s) => {
            navigate(`${spacePath(s.id)}/new`);
            onNavigate?.();
          }}
          organizationTo={organizationTo}
          onOrganizationOpen={onNavigate}
          badge={<VmDot space={space} />}
          actions={<VmActions space={space} onBusy={setVmBusy} />}
          actionsPinned={vmBusy}
        >
          <SpacePresenceLine
            spaceId={space.id}
            after={canInvite ? <SpaceInviteButton space={space} /> : null}
          />
        </SpaceSelector>
        {waiting > 0 ? <p className="sr-only">{waiting} waiting for you</p> : null}
        <div data-sidebar-sections="" className="flex min-h-0 grow flex-col">
          <SpaceAppGrid
            key={space.id}
            spaceId={space.id}
            personId={me.id}
            desktop={space.kind === "regular"}
            terminal={space.kind === "regular" && can("terminal.open")}
            apps={appItems}
            open={current.appsOpen}
            toggle={() => setState({ ...current, appsOpen: !current.appsOpen })}
            fill={current.open === null}
            appMenu={appMenu}
            home={homeApp.isHome}
            more={listedAppIds.length ? appJobPages.more : undefined}
            onNavigate={onNavigate}
            renderJobs={(app) => {
              const startedJobs = appJobs.get(app.id);
              if (!startedJobs?.length) return null;
              const jobsOpen = appJobsOpen[app.id] ?? true;
              return (
                <div key={app.id} className="shrink-0">
                  <button
                    type="button"
                    aria-expanded={jobsOpen}
                    aria-label={`${jobsOpen ? "Hide" : "Show"} jobs started by ${app.name}`}
                    onClick={() => setAppJobsOpen((map) => ({ ...map, [app.id]: !jobsOpen }))}
                    className="flex min-h-8 w-full items-center gap-2 rounded-sm px-2 text-micro font-medium text-ink-muted hover:bg-wash coarse:min-h-11"
                  >
                    <ChevronRightIcon
                      className={`size-3.5 shrink-0 ${jobsOpen ? "rotate-90" : ""}`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{app.name}</span>
                    <span className="ml-auto">{startedJobs.length}</span>
                  </button>
                  {jobsOpen ? (
                    // biome-ignore lint/a11y/useSemanticElements: a group of job rows, not a form fieldset
                    <div
                      role="group"
                      aria-label={`Jobs started by ${app.name}`}
                      data-app-jobs={app.id}
                      className="flex flex-col"
                    >
                      {startedJobs.map((job, i) => (
                        <div key={job.id} className="relative min-w-0 pb-0.5 pl-5">
                          {renderJob(job, 1)}
                          <ChildElbow
                            last={i === startedJobs.length - 1}
                            hasChildren={(childrenByParent.get(job.id)?.length ?? 0) > 0}
                          />
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            }}
          />
          <PanelSectionHeader
            id="jobs"
            label="Jobs"
            icon={BriefcaseIcon}
            bodyId={jobsBodyId}
            collapsed={current.open !== "jobs"}
            count={jobItems.length}
            onToggle={() => toggleAccordion("jobs")}
            action={
              <>
                {offerMine ? (
                  <button
                    type="button"
                    title="My jobs only"
                    aria-label="My jobs only"
                    aria-pressed={mineOnly}
                    onClick={() => setState({ ...current, mineOnly: !current.mineOnly })}
                    className={`rounded-sm transition-[color,background-color,transform] duration-100 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
                      mineOnly
                        ? "bg-splash/12 text-splash-ink hover:bg-splash/15"
                        : "text-ink-muted hover:bg-wash hover:text-ink"
                    }`}
                  >
                    <UserIcon aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  title={current.showArchived ? "Hide archived" : "Show archived"}
                  aria-label={current.showArchived ? "Hide archived" : "Show archived"}
                  aria-pressed={current.showArchived}
                  onClick={() =>
                    setState({
                      ...current,
                      showArchived: !current.showArchived,
                      // Showing the archive is a request to see it; hiding it while it is open falls back to Jobs.
                      open: !current.showArchived
                        ? "archived"
                        : current.open === "archived"
                          ? "jobs"
                          : current.open,
                    })
                  }
                  className={`rounded-sm transition-[color,background-color,transform] duration-100 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 ${
                    current.showArchived
                      ? "bg-splash/12 text-splash-ink hover:bg-splash/15"
                      : "text-ink-muted hover:bg-wash hover:text-ink"
                  }`}
                >
                  <ArchiveBoxIcon aria-hidden="true" />
                </button>
                <Link
                  to={`${home}/all`}
                  title="All jobs"
                  aria-label="All jobs"
                  onClick={onNavigate}
                  className="rounded-sm text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40"
                >
                  <QueueListIcon aria-hidden="true" />
                </Link>
                {can("jobs.start") ? (
                  <button
                    type="button"
                    title="New job"
                    aria-label="New job"
                    onClick={newJob}
                    className="rounded-sm text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40"
                  >
                    <PencilSquareIcon aria-hidden="true" />
                  </button>
                ) : null}
              </>
            }
          />
          <AnimatePresence initial={false}>
            {current.open === "jobs" ? (
              <SectionBody
                key={jobsBodyId}
                id={jobsBodyId}
                ref={jobsWindow.scrollRef}
                role="region"
                aria-label="Jobs"
                className="gap-0.5"
              >
                {regularJobs.isPending ? <PanelEmpty>Loading jobs</PanelEmpty> : null}
                {regularJobs.isSuccess && jobItems.length === 0 && !showDraftRow ? (
                  <PanelEmpty>{mineOnly ? "None of your jobs here." : "No jobs yet."}</PanelEmpty>
                ) : null}
                {jobsWindow.rows.slice(0, pinnedCount).map((job) => renderJob(job, 0, true))}
                {/* The draft of a new job leads the regular rows: a new job is never pinned. */}
                {showDraftRow ? draftRow : null}
                {jobsWindow.rows.slice(pinnedCount).map((job) => renderJob(job, 0, true))}
                <WindowMore rows={jobsWindow} />
              </SectionBody>
            ) : null}
          </AnimatePresence>

          {showArchivedSection ? (
            <>
              <PanelSectionHeader
                id="archived"
                label="Archived"
                icon={ArchiveBoxIcon}
                bodyId={archivedBodyId}
                collapsed={current.open !== "archived"}
                count={archivedItems.length}
                onToggle={() => toggleAccordion("archived")}
              />
              <AnimatePresence initial={false}>
                {current.open === "archived" ? (
                  <SectionBody
                    key={archivedBodyId}
                    id={archivedBodyId}
                    ref={archivedWindow.scrollRef}
                    role="region"
                    aria-label="Archived"
                    className="gap-0.5"
                  >
                    {archivedWindow.rows.map((job) => (
                      <JobRow
                        key={job.id}
                        job={job}
                        to={`${home}/${job.id}`}
                        spaceName={space.name}
                        active={job.id === openJobId}
                        actions={actions}
                        can={can2}
                        compactable={false}
                        error={actions.errors[job.id]}
                        onNavigate={onNavigate}
                        owner={ownerOf(job)}
                      />
                    ))}
                    <WindowMore rows={archivedWindow} />
                    {archivedJobs.isSuccess && archivedItems.length === 0 ? (
                      <PanelEmpty>{mineOnly ? "None of yours archived." : "Nothing archived."}</PanelEmpty>
                    ) : null}
                  </SectionBody>
                ) : null}
              </AnimatePresence>
            </>
          ) : null}
        </div>

        <div className="shrink-0 px-1 pt-2 pb-2">
          {can("jobs.start") ? (
            <button
              type="button"
              title="New job"
              aria-label="New job"
              onClick={newJob}
              className="prism-btn inline-flex h-10 w-full items-center justify-center gap-2 rounded-md px-3 text-ui font-semibold text-primary-content transition-[filter,transform] duration-150 active:scale-[0.98]"
            >
              <PencilSquareIcon className="size-4 shrink-0" aria-hidden="true" />
              <span>New job</span>
            </button>
          ) : null}
        </div>
      </div>

      {uninstalling ? (
        <ConfirmDelete
          heading={`Uninstall ${uninstalling.name}?`}
          description="The app, its data and its place in the panel are removed. This cannot be undone."
          confirmLabel={removeAppFiles ? "Uninstall and delete" : "Uninstall"}
          onConfirm={() => {
            uninstall.mutate({ appId: uninstalling.id, removeFiles: removeAppFiles });
            setUninstalling(null);
            setRemoveAppFiles(false);
          }}
          onCancel={() => {
            setUninstalling(null);
            setRemoveAppFiles(false);
          }}
        >
          <Check
            label="Also delete its files"
            hint="Otherwise the folder stays as a draft you can install again."
            checked={removeAppFiles}
            onCheckedChange={setRemoveAppFiles}
          />
        </ConfirmDelete>
      ) : null}
      {transferring ? (
        <Suspense fallback={null}>
          <TransferAppDialog
            open
            onOpenChange={(o) => !o && setTransferring(null)}
            space={space}
            app={transferring.app}
            mode={transferring.mode}
          />
        </Suspense>
      ) : null}
    </nav>
  );
}
