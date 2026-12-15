import { ApiError, type jobTools, runsOnHost, type Space } from "@turnpanel/api";
import { type Ref, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useNavigate } from "react-router";
import type { ActionsApi } from "../actions/context";
import { actionPaletteItems } from "../actions/palette";
import { useTool } from "../api/hooks";
import { spaceOpenPath } from "../apps/home";
import { isAdminRole, type Me } from "../auth/session";
import { usePersonalAccess } from "../auth/turnpanel";
import { useDeveloperMode } from "../developer/mode";
import { useDirector } from "../director/useDirector";
import { statusLook } from "../jobs/status";
import { useRecentJobs } from "../jobs/useAllJobs";
import { CommandPalette } from "../palette/CommandPalette";
import { usePaletteCatalogue } from "../palette/catalogue";
import { createPaletteSearch, type PaletteItem, usageKey } from "../palette/filter";
import { type routeSearchItem, type useRecordSearchOpen, useSearchHistory } from "../palette/history";
import { usePaletteLive } from "../palette/live";
import { type PaletteJob, recentJobsSnapshot, usePaletteSnapshot } from "../palette/snapshot";
import { useWaitingFor } from "../people/useWaitingFor";
import { sectionsFor } from "../settings/sections";
import { spacePath } from "../spaces/sections";
import { settingsSectionList } from "../spaces/workspace-pages";
import { SHORTCUTS_CHANGED, type ShortcutId, shortcutHint } from "./shortcuts";
import { useDebounced } from "./useDebounced";

type JobSearchHit = jobTools.JobSearchHit;
const NO_HITS: JobSearchHit[] = [];
const NO_JOBS: PaletteJob[] = [];
type PaletteMode = "search" | "go" | "spaces";
export interface ShellPaletteHandle {
  open: (mode: PaletteMode) => void;
}

/** The state a job row shows in the palette: only the ones that say something. */
function paletteJobStatus(job: PaletteJob, waiting: string | undefined): PaletteItem["status"] {
  if (job.archivedAt) return { look: "none", label: "Archived" };
  if (job.status === "paused_usage_limit") return { look: "none", label: statusLook(job).word };
  if (job.status === "waiting")
    return waiting
      ? { look: "none", label: statusLook(job, waiting).word }
      : { look: "attention", label: "Needs you" };
  if (job.status === "running" || job.status === "starting" || job.status === "queued")
    return { look: "running", label: "Working" };
  if (job.status === "failed") return { look: "failed", label: "Failed" };
  return undefined;
}

/**
 * Shared navigation and conversation catalogue. Jobs match on title here and on
 * message text through `jobs.search`; the palette scopes the pool before ranking.
 */
function usePaletteItems({
  spaces,
  quickSpaces,
  selected,
  me,
  jobs,
  waitingOf,
  hits,
  actions,
  catalogue,
  pins,
}: {
  spaces: Space[];
  quickSpaces: Space[];
  selected: Space | undefined;
  me: Me;
  jobs: { job: PaletteJob; space: Space }[];
  waitingOf: (job: PaletteJob) => string | undefined;
  hits: JobSearchHit[];
  actions: ActionsApi;
  catalogue: PaletteItem[];
  pins: string[];
}): PaletteItem[] {
  const developer = useDeveloperMode();
  const { personal } = usePersonalAccess();
  const hasDirector = useDirector().data?.available === true;
  const [shortcutVersion, setShortcutVersion] = useState(0);
  useEffect(() => {
    const changed = () => setShortcutVersion((version) => version + 1);
    window.addEventListener(SHORTCUTS_CHANGED, changed);
    return () => window.removeEventListener(SHORTCUTS_CHANGED, changed);
  }, []);
  return useMemo(() => {
    void shortcutVersion;
    const order = quickSpaces;
    const out: PaletteItem[] = spaces
      .filter((s) => !runsOnHost(s) || isAdminRole(me.role))
      .map((s) => {
        const n = order.indexOf(s);
        return {
          id: `space-${s.id}`,
          group: "Spaces" as const,
          usage: { type: "space" as const, id: s.id, spaceId: s.id },
          label: s.name,
          hint: runsOnHost(s) ? "This computer, not sandboxed" : undefined,
          to: spaceOpenPath(s.id),
          shortcut: n >= 0 && n < 9 ? shortcutHint(`space${n + 1}` as ShortcutId) : undefined,
        };
      });
    const pinned = new Set(pins);
    const messageMatches = new Set(hits.filter((hit) => hit.matchedIn !== "title").map((hit) => hit.job.id));
    for (const { job, space } of jobs) {
      if (messageMatches.has(job.id)) continue;
      out.push({
        id: `job-${job.id}`,
        group: "Jobs",
        usage: { type: "job", id: job.id, spaceId: space.id },
        pinned: pinned.has(job.id),
        label: job.title,
        hint: space.name,
        status: paletteJobStatus(job, waitingOf(job)),
        to: `${spacePath(space.id)}/${job.id}`,
      });
    }
    const listed = new Set(jobs.map((j) => j.job.id));
    for (const hit of hits) {
      const space = spaces.find((s) => s.id === hit.spaceId);
      if (!space) continue;
      // A title match is already listed by the filter; a message match only exists on the server.
      if (hit.matchedIn === "title" && listed.has(hit.job.id)) continue;
      out.push({
        id: `job-${hit.job.id}`,
        group: "Jobs",
        usage: { type: "job", id: hit.job.id, spaceId: space.id },
        pinned: pinned.has(hit.job.id),
        label: hit.job.title,
        hint: space.name,
        snippet: hit.snippet || undefined,
        status: paletteJobStatus(hit.job, waitingOf(hit.job)),
        always: true,
        to: `${spacePath(space.id)}/${hit.job.id}`,
      });
    }
    out.push(...catalogue);
    // Pages and actions come from the action registry, so this is the only list (actions.md section 2).
    out.push(
      ...actionPaletteItems(actions, {
        selected,
        settingsPages: settingsSectionList(me.role, developer, personal, hasDirector),
        // Migrate is for organization admins only (space-migration.md section 2).
        spaceSettingsPages: selected
          ? sectionsFor(selected).filter((s) => s.id !== "migrate" || isAdminRole(me.role))
          : [],
      }),
    );
    return out;
  }, [
    spaces,
    quickSpaces,
    selected,
    me.role,
    jobs,
    waitingOf,
    hits,
    catalogue,
    pins,
    actions,
    developer,
    personal,
    hasDirector,
    shortcutVersion,
  ]);
}

/** Keeps the catalogue and search index ready in the signed-in shell. Only the dialog mounts on open. */
export function ShellPalette({
  ref,
  spaces,
  quickSpaces,
  selected,
  me,
  actions,
  visible,
  terminalAllowed,
  currentItem,
  openJobId,
  workdir,
  pathname,
  search,
  recordOpen,
}: {
  ref: Ref<ShellPaletteHandle>;
  spaces: Space[];
  quickSpaces: Space[];
  selected: Space | undefined;
  me: Me;
  actions: ActionsApi;
  visible: Set<string> | null;
  terminalAllowed: boolean;
  currentItem: ReturnType<typeof routeSearchItem>;
  openJobId: string | undefined;
  workdir: string | undefined;
  pathname: string;
  search: string;
  recordOpen: ReturnType<typeof useRecordSearchOpen>;
}) {
  const navigate = useNavigate();
  const [mode, setMode] = useState<PaletteMode | null>(null);
  const [query, setQuery] = useState("");
  const all = useRecentJobs(200);
  const denied = all.error instanceof ApiError && all.error.code === "forbidden";
  const jobsSnapshot = usePaletteSnapshot(me.id, "jobs", recentJobsSnapshot, all.data?.items, denied);
  const jobs = useMemo(() => {
    const byId = new Map(spaces.map((space) => [space.id, space]));
    return (jobsSnapshot ?? NO_JOBS).flatMap((job) => {
      const space = byId.get(job.spaceId);
      return space && !job.archivedAt ? [{ job, space }] : [];
    });
  }, [jobsSnapshot, spaces]);
  const allJobs = useMemo(() => jobs.map(({ job }) => job), [jobs]);
  const waitingOf = useWaitingFor(spaces, allJobs);
  const history = useSearchHistory(me.id);
  usePaletteLive(spaces, selected?.id);
  const searched = useDebounced(query.trim(), 200);
  // Cmd/Ctrl+K also reads job titles and messages on the server; the broker limits it to spaces the person can read.
  const hits = useTool(
    "jobs.search",
    { query: searched, limit: 8 },
    { enabled: mode === "search" && searched === query.trim() && searched.length >= 2 },
  );
  const catalogue = usePaletteCatalogue({
    open: mode === "search" || mode === "go",
    spaces,
    selected,
    folder:
      pathname === (selected && spacePath(selected.id, "files"))
        ? (new URLSearchParams(search).get("path") ?? undefined)
        : undefined,
    workdir,
    history: history.items,
    me,
    visible,
    terminalAllowed,
  });
  const items = usePaletteItems({
    spaces,
    quickSpaces,
    selected,
    me,
    jobs,
    catalogue: catalogue.items,
    pins: catalogue.pins,
    waitingOf,
    hits:
      mode === "search" && searched === query.trim() && searched.length >= 2
        ? (hits.data?.items ?? NO_HITS)
        : NO_HITS,
    actions,
  });
  const rank = useMemo(
    () =>
      createPaletteSearch(items, history.counts, {
        current: currentItem,
        spaceId: selected?.id,
        jobId: openJobId,
        workdir,
      }),
    [items, history.counts, currentItem, selected?.id, openJobId, workdir],
  );
  const spaceItems = useMemo(() => items.filter((item) => item.group === "Spaces"), [items]);
  const rankSpaces = useMemo(
    () => createPaletteSearch(spaceItems, history.counts, { spaceId: selected?.id }),
    [spaceItems, history.counts, selected?.id],
  );
  const select = (item: PaletteItem) => {
    // A selection that leaves the same item or space open has no navigation transition to count.
    if (
      item.usage &&
      ((currentItem && usageKey(currentItem) === usageKey(item.usage)) ||
        (item.usage.type === "space" && item.usage.id === selected?.id))
    )
      recordOpen({ items: [item.usage] });
    if (item.run) item.run();
    else if (item.to) navigate(item.to);
  };
  return (
    <PaletteDialog
      ref={ref}
      items={items}
      rank={rank}
      spaceItems={spaceItems}
      rankSpaces={rankSpaces}
      onSelect={select}
      onModeChange={setMode}
      onQueryChange={setQuery}
      searching={mode === "search" && searched === query.trim() && hits.isFetching}
    />
  );
}

/** Only this subtree renders on the shortcut. Data observers react after it has focused the input. */
function PaletteDialog({
  ref,
  items,
  rank,
  spaceItems,
  rankSpaces,
  onSelect,
  onModeChange,
  onQueryChange,
  searching,
}: {
  ref: Ref<ShellPaletteHandle>;
  items: PaletteItem[];
  rank: ReturnType<typeof createPaletteSearch>;
  spaceItems: PaletteItem[];
  rankSpaces: ReturnType<typeof createPaletteSearch>;
  onSelect: (item: PaletteItem) => void;
  onModeChange: (mode: PaletteMode | null) => void;
  onQueryChange: (query: string) => void;
  searching: boolean;
}) {
  const [mode, setMode] = useState<PaletteMode | null>(null);
  const startedAt = useRef<number | null>(null);
  useImperativeHandle(
    ref,
    () => ({
      open(next) {
        if (mode === next) return;
        startedAt.current = performance.now();
        flushSync(() => setMode(next));
        onQueryChange("");
      },
    }),
    [mode, onQueryChange],
  );
  useEffect(() => onModeChange(mode), [mode, onModeChange]);

  const close = () => {
    setMode(null);
    onQueryChange("");
    startedAt.current = null;
  };
  if (mode === null) return null;
  return (
    <CommandPalette
      key={mode}
      open
      mode={mode}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      items={mode === "spaces" ? spaceItems : items}
      rank={mode === "spaces" ? rankSpaces : rank}
      onInputFocus={() => {
        const start = startedAt.current;
        if (start === null) return;
        startedAt.current = null;
        const name = "turnpanel.palette.open";
        performance.clearMeasures(name);
        const { duration } = performance.measure(name, { start, end: performance.now() });
        console.debug(`[${name}] ${Math.round(duration)} ms`);
      }}
      onSelect={(item) => {
        close();
        onSelect(item);
      }}
      onQueryChange={onQueryChange}
      searching={searching}
    />
  );
}
