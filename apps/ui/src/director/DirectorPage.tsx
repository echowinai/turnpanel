import {
  ArrowPathIcon,
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  BookOpenIcon,
  Cog6ToothIcon,
  EllipsisHorizontalIcon,
  GlobeAltIcon,
  MicrophoneIcon,
  PauseIcon,
  PlayIcon,
  QueueListIcon,
  SparklesIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { DirectorStatus, Space } from "@turnpanel/api";
import { DropdownMenu, Popover } from "radix-ui";
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useOutletContext } from "react-router";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, floatLayer, IconButton, menuItem } from "../design/button";
import { Callout, ConfirmDialog, ErrorBlock, Outcome, Page, PageSkeleton } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { JobOrbit } from "../jobs/JobOrbit";
import { Sheet } from "../shell/Sheet";
import { useVoiceSession } from "../voice/VoicePanel";
import { DirectorActiveJobs } from "./DirectorActiveJobs";
import { DirectorAutomationReviews } from "./DirectorAutomationReviews";
import { DirectorCanvas } from "./DirectorCanvas";
import { DirectorCanvasApp } from "./DirectorCanvasApp";
import { DirectorHarnessSelect, DirectorModelPicker } from "./DirectorControls";
import { DirectorInspector } from "./DirectorInspector";
import { usePlan } from "./DirectorPlan";
import { DirectorServiceReviews } from "./DirectorServiceReviews";
import { DirectorSetup } from "./DirectorSetup";
import { DirectorUsageCompact } from "./DirectorUsage";
import { VoiceKeyDialog } from "./DirectorVoice";
import { DirectorWorkView } from "./DirectorWorkView";
import { lazyJobView as JobView } from "./lazy-job-view";
import {
  directorStateWords,
  pausedWords,
  UNAVAILABLE_WORDS,
  useDirector,
  useDirectorAction,
} from "./useDirector";
import {
  computeDirectorPulse,
  type InspectTarget,
  useDirectorCanvas,
  useDirectorOutcomes,
  useDirectorOverview,
  useDirectorWork,
} from "./useDirectorData";

type PanelTab = "work" | "canvas" | "systems";

function tabFromLocation(pathname: string, search: string): { tab: PanelTab | null; board?: boolean } {
  if (pathname.startsWith("/director/canvas")) return { tab: "canvas" };
  if (pathname.startsWith("/director/map") || pathname.startsWith("/director/systems"))
    return { tab: "systems" };
  if (pathname.startsWith("/director/board")) return { tab: "work", board: true };
  if (pathname.startsWith("/director/work")) return { tab: "work" };
  const view = new URLSearchParams(search).get("view");
  if (view === "canvas") return { tab: "canvas" };
  if (view === "systems" || view === "map") return { tab: "systems" };
  if (view === "board") return { tab: "work", board: true };
  if (view === "work") return { tab: "work" };
  return { tab: null };
}

const PANEL_STORAGE_KEY = "turnpanel:director:panel";

function readStoredPanel(): { open?: boolean; tab?: PanelTab } {
  try {
    const raw = window.sessionStorage.getItem(PANEL_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { open?: unknown; tab?: unknown };
    return {
      ...(typeof parsed.open === "boolean" ? { open: parsed.open } : {}),
      ...(parsed.tab === "work" || parsed.tab === "canvas" || parsed.tab === "systems"
        ? { tab: parsed.tab }
        : {}),
    };
  } catch {
    return {};
  }
}

function writeStoredPanel(state: { open: boolean; tab: PanelTab }) {
  try {
    window.sessionStorage.setItem(PANEL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* Ignore storage quota or restricted environments. */
  }
}

const PANEL_TABS: readonly { id: PanelTab; label: string; icon: typeof QueueListIcon }[] = [
  { id: "work", label: "Work", icon: QueueListIcon },
  { id: "canvas", label: "Canvas", icon: SparklesIcon },
  { id: "systems", label: "Systems", icon: GlobeAltIcon },
];

/** Minimum sheet width to dock the toggleable Operations panel side-by-side beside Director Chat. */
const SIDE_BY_SIDE_MIN_WIDTH = 880;

/** `/director/*` (director.md section 11): the off state, setup, or the chat-first Director studio. */
export function DirectorPage() {
  const director = useDirector();
  if (director.isPending) {
    return (
      <Sheet label="Director">
        <PageSkeleton label="Loading Director" />
      </Sheet>
    );
  }
  if (director.isError) {
    return (
      <Sheet label="Director">
        <Page title="Director">
          <ErrorBlock error={director.error} onRetry={() => void director.refetch()} />
        </Page>
      </Sheet>
    );
  }
  const status = director.data;
  if (!status?.available) {
    const why = status?.unavailableReason ? UNAVAILABLE_WORDS[status.unavailableReason] : undefined;
    return (
      <Sheet label="Director">
        <Page title="Director" description={why ?? "Director isn't available to you here."}>
          <Link to="/" className={`${buttonLinkClass("neutral")} self-start`}>
            Back to home
          </Link>
        </Page>
      </Sheet>
    );
  }
  if (!status.setUp) return <DirectorSetup status={status} />;
  if (!status.enabled || !status.spaceId || !status.jobId) return <DirectorOff />;
  return (
    <DirectorStudio key={status.jobId} status={{ ...status, spaceId: status.spaceId, jobId: status.jobId }} />
  );
}

function DirectorOff() {
  const enable = useDirectorAction("director.enable");
  return (
    <Sheet label="Director">
      <Page
        title="Director"
        description="Your personal command center for running this organization. It works in a space of its own with your admin access."
      >
        <div className="flex max-w-prose flex-col gap-4">
          <p className="text-body text-ink-muted">
            Director looks after your spaces, services, automations, apps and delegated jobs, asks you before
            anything that matters, and can answer your jobs' requests when you are away.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={enable.isPending} onClick={() => enable.mutate({})}>
              {enable.isPending ? "Turning on" : "Turn on Director"}
            </Button>
          </div>
          <Outcome error={enable.error} />
        </div>
      </Page>
    </Sheet>
  );
}

type Located = DirectorStatus & { spaceId: string; jobId: string };

function DirectorStudio({ status }: { status: Located }) {
  const location = useLocation();
  const outlet = useOutletContext<{ spaces?: Space[] } | null>();
  const spaces = outlet?.spaces ?? [];

  // `spaces.list` leaves Director spaces out (director.md section 2), so fetch this one by id.
  const spaceQuery = useTool("spaces.get", {}, { space: status.spaceId, retry: 1 });
  const directorSpace = spaceQuery.data;

  const save = useDirectorAction("director.settings.set");
  const pause = useDirectorAction("director.pause");
  const resume = useDirectorAction("director.resume");
  const reset = useDirectorAction("director.reset");
  const askSend = useToolMutation("jobs.send", { space: status.spaceId });

  const [confirmingReset, setConfirmingReset] = useState(false);
  const [inspectStack, setInspectStack] = useState<InspectTarget[]>([]);
  const inspectTarget = inspectStack.at(-1) ?? null;
  const openInspect = (target: InspectTarget) => setInspectStack([target]);
  const pushInspect = (target: InspectTarget) => setInspectStack((prev) => [...prev, target]);
  const popInspect = () => setInspectStack((prev) => prev.slice(0, -1));
  const clearInspect = () => setInspectStack([]);

  const initialRoute = tabFromLocation(location.pathname, location.search);
  const storedPanel = readStoredPanel();
  const [workTarget, setWorkTarget] = useState<HTMLDivElement | null>(null);
  const [panelTab, setPanelTab] = useState<PanelTab>(() => initialRoute.tab ?? storedPanel.tab ?? "work");

  // Chat is the primary pane on the left; the Operations panel (Work / Systems) toggles on the right.
  const rootRef = useRef<HTMLDivElement>(null);
  const [sideBySide, setSideBySide] = useState(false);
  const sideBySideRef = useRef(false);
  const [dockedPanelOpen, setDockedPanelOpen] = useState(() => storedPanel.open ?? true);
  const [narrowPanelOpen, setNarrowPanelOpen] = useState(false);
  const [panelExpanded, setPanelExpanded] = useState(() => Boolean(initialRoute.board));

  useEffect(() => {
    writeStoredPanel({ open: dockedPanelOpen, tab: panelTab });
  }, [dockedPanelOpen, panelTab]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const fits = el.clientWidth >= SIDE_BY_SIDE_MIN_WIDTH;
      sideBySideRef.current = fits;
      setSideBySide(fits);
      if (fits) setNarrowPanelOpen(false);
    };
    measure();
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const panelOpen = sideBySide ? dockedPanelOpen : narrowPanelOpen;
  const setPanelOpen = sideBySide ? setDockedPanelOpen : setNarrowPanelOpen;

  const work = useDirectorWork(true);
  const canvasQuery = useDirectorCanvas(true);
  const outcomesQuery = useDirectorOutcomes(true);
  const overview = useDirectorOverview(true);
  const wasRunning = useRef(false);
  const refreshOverview = overview.refetch;
  useEffect(() => {
    if (wasRunning.current && status.state !== "running") void refreshOverview();
    wasRunning.current = status.state === "running";
  }, [status.state, refreshOverview]);
  const plan = usePlan(status.spaceId, true);

  const activeCanvas = canvasQuery.data?.canvas ?? null;
  const seenCanvasRev = useRef<number | null>(null);
  useEffect(() => {
    if (!canvasQuery.isSuccess) return;
    if (!activeCanvas) {
      seenCanvasRev.current = 0;
      return;
    }
    const prev = seenCanvasRev.current;
    seenCanvasRev.current = activeCanvas.revision;
    if (prev !== null && activeCanvas.revision > prev && activeCanvas.focus) {
      setInspectStack([]);
      setPanelTab("canvas");
      if (sideBySideRef.current) setDockedPanelOpen(true);
      else setNarrowPanelOpen(true);
    }
  }, [canvasQuery.isSuccess, activeCanvas]);

  const workItems = work.data?.items ?? [];
  const overviewSpaces = overview.data?.spaces ?? [];
  const pulse = computeDirectorPulse(status, workItems, overviewSpaces);

  const paused = status.state === "paused";
  const session = useVoiceSession(status.spaceId, status.jobId, paused);
  const [editingKey, setEditingKey] = useState(false);
  const missingKey = session.gate?.available === false && session.gate.missingKey;
  const voice = {
    ...session,
    label: missingKey ? "Set up Gemini Live" : `Talk to ${status.name}`,
    blocked: paused ? "Resume Director to talk." : missingKey ? null : session.blocked,
    start: missingKey ? () => setEditingKey(true) : session.start,
  };

  const mayResume = paused && (status.pausedReason === "person" || status.pausedReason === "budget");

  const showPanel = panelOpen || inspectTarget !== null;
  const panelFullWidth = showPanel && panelExpanded;
  const overlayPanel = showPanel && !sideBySide && !panelFullWidth;

  // Respond cleanly to deep-links (/director/work, /director/board, /director/map, /director/systems, /director/chat, ?view=)
  useEffect(() => {
    if (location.pathname.startsWith("/director/chat")) {
      clearInspect();
      setPanelExpanded(false);
      if (!sideBySideRef.current) setNarrowPanelOpen(false);
      return;
    }
    const next = tabFromLocation(location.pathname, location.search);
    if (next.tab) {
      clearInspect();
      setPanelTab(next.tab);
      if (next.board) setPanelExpanded(true);
      if (sideBySideRef.current) setDockedPanelOpen(true);
      else setNarrowPanelOpen(true);
    }
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!overlayPanel && !inspectTarget && !panelFullWidth) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      if (inspectStack.length > 1) popInspect();
      else if (inspectTarget) clearInspect();
      else if (panelFullWidth) setPanelExpanded(false);
      else if (overlayPanel) setPanelOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlayPanel, inspectTarget, inspectStack.length, panelFullWidth, setPanelOpen]);

  const focusChat = () => {
    setPanelExpanded(false);
    if (!sideBySide) {
      clearInspect();
      setNarrowPanelOpen(false);
    }
  };

  const askDirector = (prompt: string) => {
    const text = prompt.trim();
    if (!text) return;
    setPanelExpanded(false);
    if (!sideBySide) {
      clearInspect();
      setNarrowPanelOpen(false);
    }
    askSend.mutate({ jobId: status.jobId, message: { text } });
  };

  const stateDot =
    status.state === "running"
      ? "bg-accent live-dot"
      : status.state === "paused"
        ? status.pausedReason === "budget"
          ? "bg-error"
          : "bg-warning"
        : "bg-ink-subtle";

  const activeWorkCount = pulse.activeJobs.length + pulse.waitingJobs.length;
  const hasWaitingWork = pulse.waitingJobs.length > 0;

  return (
    <Sheet label="Director">
      <div ref={rootRef} className="relative flex h-full min-h-0 flex-row overflow-hidden bg-sheet">
        {/* PRIMARY PANE: Director Chat (always mounted so drafts and voice sessions never reset) */}
        <div
          hidden={panelFullWidth}
          className="@container/director-chat relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-sheet"
          inert={overlayPanel}
        >
          <header className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1.5 border-b border-line bg-sheet bg-[linear-gradient(110deg,rgba(64,184,255,0.10),transparent_50%,rgba(137,110,255,0.09))] px-2 py-1 [reading-flow:grid-rows] @max-[40rem]/director-chat:grid-cols-[minmax(0,1fr)_auto] @max-[40rem]/director-chat:gap-y-1">
            <div className="min-w-0">
              <Popover.Root>
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    aria-label={`${status.name} status and usage`}
                    className="flex h-8 max-w-full items-center gap-2 rounded-sm px-2 text-ui transition-colors duration-[140ms] hover:bg-wash coarse:h-11 coarse:min-w-11"
                  >
                    <span className="relative shrink-0">
                      <JobOrbit compact />
                      <span
                        aria-hidden="true"
                        className={`absolute bottom-0 right-0 size-2 rounded-full ring-2 ring-sheet ${stateDot}`}
                      />
                    </span>
                    <span className="min-w-0 max-w-32 truncate font-display font-semibold text-ink">
                      {status.name}
                    </span>
                    <span className="hidden shrink-0 text-micro text-ink-subtle sm:inline @max-[40rem]/director-chat:!hidden">
                      {directorStateWords(status)}
                    </span>
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    align="start"
                    sideOffset={8}
                    className={`${floatLayer} pop-in z-50 w-[min(18rem,var(--radix-popover-content-available-width))] rounded-md p-3`}
                  >
                    <div className="flex items-center justify-between gap-2 pb-1">
                      <span className="min-w-0 font-display text-ui font-semibold text-ink [overflow-wrap:anywhere]">
                        {status.name}
                      </span>
                      <span className="text-micro text-ink-muted">{directorStateWords(status)}</span>
                    </div>
                    <DirectorUsageCompact status={status} />
                    {!status.usage ? (
                      <p className="mt-2 text-micro text-ink-subtle">
                        Token usage and budget appear here once turns are recorded.
                      </p>
                    ) : null}
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>

            <div className="flex min-w-0 items-center gap-1.5 @max-[40rem]/director-chat:col-span-2 @max-[40rem]/director-chat:col-start-1 @max-[40rem]/director-chat:row-start-2">
              <span
                aria-hidden="true"
                className="h-4 w-px shrink-0 bg-line @max-[40rem]/director-chat:hidden"
              />
              <div className="w-26 shrink-0 @max-[40rem]/director-chat:w-24">
                <DirectorHarnessSelect status={status} save={save} size="sm" className="!px-2" />
              </div>
              <div className="min-w-0 max-w-48 flex-1 @max-[40rem]/director-chat:max-w-none">
                <DirectorModelPicker status={status} save={save} compact />
              </div>
            </div>

            {/* Chat actions stay reachable when the panel cannot dock. */}
            <div className="inline-flex shrink-0 items-center gap-1 @max-[40rem]/director-chat:col-start-2 @max-[40rem]/director-chat:row-start-1">
              {!sideBySide && !showPanel ? (
                <button
                  type="button"
                  aria-label="Open Canvas"
                  onClick={() => {
                    clearInspect();
                    setPanelExpanded(false);
                    setPanelTab("canvas");
                    setNarrowPanelOpen(true);
                  }}
                  className="inline-flex min-h-8 min-w-11 items-center justify-center gap-1 rounded-full bg-well px-2.5 text-micro font-medium text-ink hover:bg-wash coarse:min-h-11"
                >
                  <SparklesIcon
                    aria-hidden="true"
                    className="size-4 shrink-0 @max-[22rem]/director-chat:hidden"
                  />
                  Canvas
                  {activeCanvas ? (
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-accent" />
                  ) : null}
                </button>
              ) : null}
              <button
                type="button"
                className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-wash hover:text-ink disabled:opacity-40 coarse:size-11"
                title={voice.blocked ?? voice.label}
                aria-label={voice.label}
                disabled={voice.active || !!voice.blocked || !voice.gate}
                onClick={voice.start}
              >
                <MicrophoneIcon aria-hidden="true" className="size-4" />
              </button>

              <button
                type="button"
                aria-pressed={showPanel}
                aria-label={showPanel ? "Hide work panel" : "Show work panel"}
                title={
                  showPanel ? "Hide Work, Canvas and Systems panel" : "Show Work, Canvas and Systems panel"
                }
                onClick={() => {
                  if (showPanel) {
                    clearInspect();
                    setPanelExpanded(false);
                    setPanelOpen(false);
                  } else {
                    setPanelOpen(true);
                  }
                }}
                className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-sm transition-colors duration-[140ms] coarse:h-11 coarse:min-w-11 ${
                  !showPanel && activeWorkCount > 0 ? "px-2" : "w-8 coarse:w-11"
                } ${showPanel ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"}`}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  className="size-4 shrink-0"
                >
                  <rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2" />
                  <path d="M12.25 3.75v12.5" />
                </svg>
                {!showPanel && activeWorkCount > 0 ? (
                  <span
                    className={`rounded-full px-1.5 py-0.5 font-mono text-micro leading-none tabular-nums ${
                      hasWaitingWork ? "bg-warning/20 text-warning-ink" : "bg-well text-ink-muted"
                    }`}
                  >
                    {activeWorkCount}
                  </span>
                ) : null}
              </button>

              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <IconButton label="Director actions" className="!size-8 coarse:!size-11">
                    <EllipsisHorizontalIcon aria-hidden="true" className="size-4.5" />
                  </IconButton>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    align="end"
                    sideOffset={8}
                    className={`${floatLayer} pop-in z-50 w-56 rounded-md p-1.5`}
                  >
                    {paused ? (
                      mayResume ? (
                        <DropdownMenu.Item
                          className={menuItem}
                          disabled={resume.isPending}
                          onSelect={() => resume.mutate({})}
                        >
                          <PlayIcon aria-hidden="true" className="size-4.5 text-ink-muted" />
                          Resume Director
                        </DropdownMenu.Item>
                      ) : null
                    ) : (
                      <DropdownMenu.Item
                        className={menuItem}
                        disabled={pause.isPending}
                        onSelect={() => pause.mutate({})}
                      >
                        <PauseIcon aria-hidden="true" className="size-4.5 text-ink-muted" />
                        Pause Director
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item className={menuItem} asChild>
                      <Link to={`/spaces/${status.spaceId}/memory`} state={{ backTo: "/director" }}>
                        <BookOpenIcon aria-hidden="true" className="size-4.5 text-ink-muted" />
                        Director memory
                      </Link>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item className={menuItem} asChild>
                      <Link to="/settings/director">
                        <Cog6ToothIcon aria-hidden="true" className="size-4.5 text-ink-muted" />
                        Director settings
                      </Link>
                    </DropdownMenu.Item>
                    <DropdownMenu.Separator className="my-1 h-px bg-line" />
                    <DropdownMenu.Item
                      className={menuItem}
                      disabled={reset.isPending}
                      onSelect={() => setConfirmingReset(true)}
                    >
                      <ArrowPathIcon aria-hidden="true" className="size-4.5 text-ink-muted" />
                      Start over
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
          </header>

          {/* Live voice panel, voice errors, paused & action callouts */}
          {voice.live ? (
            <div className="shrink-0 px-4 pt-2 sm:px-8">
              <div className="mx-auto w-full max-w-[1120px]">{voice.live}</div>
            </div>
          ) : null}
          {voice.error ? (
            <div className="shrink-0 px-4 pt-2 sm:px-8">
              <p role="alert" className="mx-auto w-full max-w-[1120px] text-ui text-error-ink">
                {voice.error}
              </p>
            </div>
          ) : null}
          {paused || pause.error || save.error || askSend.error ? (
            <div className="shrink-0 px-4 pt-3 sm:px-8">
              <div className="mx-auto flex w-full max-w-[1120px] flex-col gap-2">
                {pause.error ? <Outcome error={pause.error} /> : null}
                {save.error ? <Outcome error={save.error} /> : null}
                {askSend.error ? <Outcome error={askSend.error} /> : null}
                {paused ? (
                  <Callout tone={status.pausedReason === "budget" ? "danger" : "warning"}>
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="min-w-0 flex-1">{pausedWords(status.pausedReason)}</span>
                      {mayResume ? (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={resume.isPending}
                          onClick={() => resume.mutate({})}
                        >
                          {resume.isPending ? "Resuming" : "Resume"}
                        </Button>
                      ) : null}
                      {status.pausedReason === "budget" ? (
                        <Link to="/settings/director" className={buttonLinkClass("neutral")}>
                          Change the budget
                        </Link>
                      ) : null}
                    </div>
                    {resume.error ? <Outcome error={resume.error} /> : null}
                  </Callout>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Main Director Chat Transcript & Composer */}
          <div className="min-h-0 flex-1">
            {directorSpace ? (
              <Suspense fallback={<PageSkeleton label="Loading Director's chat" />}>
                <JobView
                  key={status.jobId}
                  voice={voice}
                  jobId={status.jobId}
                  space={directorSpace}
                  embed={{
                    readOnly: paused,
                    compact: false,
                    page: true,
                    wide: true,
                    agentName: status.name,
                    workTarget,
                    pinned: (
                      <DirectorActiveJobs items={work.data?.items} spaces={spaces} name={status.name} />
                    ),
                    aboveComposer: !panelFullWidth ? (
                      <>
                        <DirectorAutomationReviews spaces={overviewSpaces} />
                        {status.serviceReviews?.length ? (
                          <DirectorServiceReviews reviews={status.serviceReviews} />
                        ) : null}
                      </>
                    ) : null,
                  }}
                />
              </Suspense>
            ) : spaceQuery.error ? (
              <div className="px-4 py-3 sm:px-6">
                <Outcome error={spaceQuery.error} />
              </div>
            ) : (
              <PageSkeleton label="Loading Director's chat" />
            )}
          </div>
        </div>

        {/* Narrow-screen dismiss scrim */}
        {overlayPanel ? (
          <button
            type="button"
            aria-label="Dismiss panel"
            onClick={() => {
              clearInspect();
              setPanelOpen(false);
            }}
            className="absolute inset-0 z-20 bg-scrim"
          />
        ) : null}

        {/* RIGHT TOGGLEABLE OPERATIONS PANEL: Work (tickets + board + plan) · Systems · Inspector */}
        {showPanel ? (
          <aside
            aria-label="Director operations panel"
            data-panel-expanded={panelFullWidth ? "true" : "false"}
            className={
              panelFullWidth
                ? "@container/director-ops flex min-h-0 min-w-0 flex-1 flex-col bg-sheet"
                : sideBySide
                  ? "@container/director-ops flex min-h-0 w-[min(40%,500px)] min-w-[360px] shrink-0 flex-col border-l border-line bg-sheet"
                  : "@container/director-ops absolute inset-y-0 right-0 z-30 flex min-h-0 w-[min(500px,100%)] flex-col bg-sheet shadow-float"
            }
          >
            {inspectTarget ? (
              <DirectorInspector
                target={inspectTarget}
                spaces={spaces}
                overviewSpaces={overviewSpaces}
                onClose={clearInspect}
                onBack={inspectStack.length > 1 ? popInspect : clearInspect}
                backLabel={
                  inspectStack.length > 1
                    ? "Back"
                    : panelTab === "systems"
                      ? "Back to Systems"
                      : panelTab === "canvas"
                        ? "Back to Canvas"
                        : "Back to Work"
                }
                onSelect={pushInspect}
                onAskDirector={askDirector}
                asking={askSend.isPending}
                paused={paused}
              />
            ) : (
              <>
                {/* Operations panel tabs and window controls */}
                <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-1 border-b border-line bg-sheet px-2 py-1 @max-[25rem]/director-ops:px-1">
                  <nav aria-label="Director views" className="inline-flex items-center gap-0.5">
                    {PANEL_TABS.map((t) => {
                      const Icon = t.icon;
                      const active = panelTab === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setPanelTab(t.id)}
                          title={t.label}
                          className={`inline-flex h-7 min-w-7 items-center justify-center gap-1 rounded-sm px-2 text-micro font-medium transition-colors duration-[140ms] focus-visible:-outline-offset-2 coarse:h-11 coarse:min-w-11 @max-[25rem]/director-ops:px-1.5 ${
                            active ? "bg-well text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
                          }`}
                        >
                          <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                          <span className={active ? undefined : "@max-[22rem]/director-ops:sr-only"}>
                            {t.label}
                          </span>
                          {t.id === "work" && activeWorkCount > 0 ? (
                            <span className="font-mono text-micro text-ink-subtle">{activeWorkCount}</span>
                          ) : null}
                          {t.id === "canvas" && activeCanvas ? (
                            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent" />
                          ) : null}
                        </button>
                      );
                    })}
                  </nav>

                  <div className="flex shrink-0 items-center gap-1">
                    <IconButton
                      label={panelFullWidth ? "Exit full-width panel" : "Expand panel to full width"}
                      aria-pressed={panelFullWidth}
                      onClick={() => setPanelExpanded((v) => !v)}
                      className="!size-8 coarse:!size-11"
                    >
                      {panelFullWidth ? (
                        <ArrowsPointingInIcon aria-hidden="true" className="size-4" />
                      ) : (
                        <ArrowsPointingOutIcon aria-hidden="true" className="size-4" />
                      )}
                    </IconButton>
                    <IconButton
                      label="Close work panel"
                      onClick={() => {
                        setPanelExpanded(false);
                        setPanelOpen(false);
                      }}
                      className="!size-8 coarse:!size-11"
                    >
                      <XMarkIcon aria-hidden="true" className="size-4" />
                    </IconButton>
                  </div>
                </div>

                {panelFullWidth ? <DirectorAutomationReviews spaces={overviewSpaces} /> : null}
                {/* Pending service approvals stay visible even when the Operations panel is expanded full width */}
                {panelFullWidth && status.serviceReviews?.length ? (
                  <div className="shrink-0 border-b border-line px-4 py-2.5">
                    <DirectorServiceReviews reviews={status.serviceReviews} layout="panel" />
                  </div>
                ) : null}

                {/* Panel Content */}
                {panelTab === "canvas" ? (
                  <DirectorCanvasApp
                    spaceId={status.spaceId}
                    canvas={activeCanvas}
                    live={canvasQuery.data?.live}
                    spaces={spaces}
                    loading={canvasQuery.isPending}
                    fetching={canvasQuery.isFetching}
                    error={canvasQuery.error}
                    paused={paused}
                    asking={askSend.isPending}
                    onRefresh={() => {
                      void canvasQuery.refetch();
                      void work.refetch();
                      void overview.refetch();
                    }}
                    onInspect={openInspect}
                    onAskDirector={askDirector}
                  />
                ) : panelTab === "systems" ? (
                  <DirectorCanvas
                    status={status}
                    spaces={spaces}
                    workItems={workItems}
                    overviewSpaces={overviewSpaces}
                    loading={overview.isPending}
                    fetching={overview.isFetching}
                    error={overview.error}
                    onRefresh={() => {
                      void overview.refetch();
                      void work.refetch();
                    }}
                    selectedTarget={inspectTarget}
                    onInspect={openInspect}
                  />
                ) : (
                  <DirectorWorkView
                    activityRef={setWorkTarget}
                    items={workItems}
                    outcomes={outcomesQuery.data?.items ?? []}
                    outcomesLoading={outcomesQuery.isPending}
                    loading={work.isPending}
                    spaces={spaces}
                    workError={
                      work.error ??
                      (work.data?.unavailableNodes?.length
                        ? new Error("Some computers are unavailable. Their jobs may be missing.")
                        : null)
                    }
                    plan={plan}
                    space={status.spaceId}
                    jobId={status.jobId}
                    paused={paused}
                    expanded={panelFullWidth}
                    onInspect={openInspect}
                    onChatActivity={focusChat}
                  />
                )}
              </>
            )}
          </aside>
        ) : null}

        {session.consent}
        {editingKey && !paused ? (
          <VoiceKeyDialog
            spaceId={status.spaceId}
            onClose={() => setEditingKey(false)}
            onReady={session.start}
          />
        ) : null}

        <ConfirmDialog
          open={confirmingReset}
          onOpenChange={setConfirmingReset}
          title="Start over?"
          confirmLabel="Start over"
          pending={reset.isPending}
          error={reset.error}
          onConfirm={() => reset.mutate({}, { onSuccess: () => setConfirmingReset(false) })}
        >
          <p>
            This conversation is archived and Director starts a new one. Its memory, skills, plan and
            everything it made stay.
          </p>
        </ConfirmDialog>
      </div>
    </Sheet>
  );
}
