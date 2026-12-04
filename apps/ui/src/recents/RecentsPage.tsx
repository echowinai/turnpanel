import { ChevronRightIcon, ClockIcon, FunnelIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { matchPath, useLocation } from "react-router";
import { canUse, useVisibleTools } from "../api/capabilities";
import { useSession } from "../auth/session";
import { graphemeCount } from "../design/emoji-text";
import { ErrorBlock, RowsSkeleton } from "../design/kit";
import { useAllJobs } from "../jobs/useAllJobs";
import { useWaitingFor } from "../people/useWaitingFor";
import { useJobActions } from "./actions";
import { useRecentNavigation } from "./navigation";
import { PanelIconButton } from "./PanelIconButton";
import type { PageContext } from "./pages";
import { LABEL_CLASS, RecentRow, ShadowRow, SLOT_GUTTER, SLOT_TEXT_PAD } from "./RecentRow";
import { RecentsFilter, type SpaceOption } from "./RecentsFilter";
import {
  activeSpaces,
  completionHappened,
  countAppRows,
  filterAssignedTo,
  filterBySpace,
  filterOutApps,
  holdSeen,
  RECENT_LIMIT,
  type RecentJobSource,
  type RecentSignals,
  rowsFor,
  type StatusStamps,
  selectRecent,
  shadowJob,
  signalsFor,
  statusStamps,
} from "./select";
import { useRecentsState } from "./state";
import { TravellingIndicator } from "./TravellingIndicator";

const jobPath = (job: { spaceId: string; id: string }) => `/spaces/${job.spaceId}/jobs/${job.id}`;

/** Emoji icons draw beside the name in the filter; an image or letter icon does not. */
const emojiOf = (space: Space): string | undefined => {
  const icon = space.icon?.trim();
  return icon && !/^(https?:\/\/|data:image\/|\/)/.test(icon) && graphemeCount(icon) <= 2 ? icon : undefined;
};

/** Squares2X2Icon's app grid, struck through while app jobs are hidden, so the state shows in shape as well as tint. */
function AppJobsIcon({ hidden }: { hidden: boolean }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25ZM13.5 6a2.25 2.25 0 0 1 2.25-2.25H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM13.5 15.75a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25A2.25 2.25 0 0 1 13.5 18v-2.25Z"
      />
      {hidden ? <path strokeLinecap="round" strokeWidth={2} d="M3 3l18 18" /> : null}
    </svg>
  );
}

/** One active filter, named, with the X that clears it. */
function FilterChip({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className="inline-flex h-8 min-w-0 max-w-full shrink items-center gap-2 rounded-full bg-splash/12 px-3 text-ui font-medium text-splash-ink transition-colors duration-150 hover:bg-splash/16 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 coarse:min-h-11"
    >
      <FunnelIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 truncate">{children}</span>
      <XMarkIcon className="size-3.5 shrink-0" aria-hidden="true" />
    </button>
  );
}

/**
 * The jobs a person marked read: a job that left the unread set because it was opened keeps the slot it held
 * (without the Done mark) until another job finishes a turn, so opening a job never moves it.
 */
function useSeenHold(unread: ReadonlySet<string>, jobs: readonly RecentJobSource[]): ReadonlySet<string> {
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const previous = useRef<{ unread: ReadonlySet<string>; stamps: StatusStamps } | null>(null);
  // Before paint, so the row never flashes into the quiet tail and back.
  useLayoutEffect(() => {
    const last = previous.current;
    if (last) {
      if (completionHappened(last.stamps, jobs)) setHeld((h) => (h.size === 0 ? h : new Set()));
      else setHeld((h) => holdSeen(h, last.unread, unread));
    }
    previous.current = { unread, stamps: statusStamps(jobs) };
  }, [unread, jobs]);
  return held;
}

/**
 * The "Recent jobs" page of the right column (v1's RecentJobs.tsx), full height: jobs across the spaces the person
 * can reach.
 *
 * Two faces, one toggle: LIVE shows only what is running, waiting on you, or newly finished; RECENT widens it to
 * the last 20 jobs by recency. A funnel narrows either face to the jobs assigned to the person and the spaces ticked, a clock switches the face, an
 * app grid hides the jobs apps started (and every job under them), and the chevron folds the whole column to a 40px strip (the frame calls `onToggle`). Rows take a pin, an archive
 * button on hover, and the job's context menu on right-click or touch hold.
 */
export function RecentsPage({ spaces, onNavigate, onToggle }: PageContext) {
  const me = useSession().data;
  // The card's memory is per person: a different person (or the session arriving) starts a fresh read of it.
  return <RecentsCard key={me?.id ?? "anon"} spaces={spaces} onNavigate={onNavigate} onToggle={onToggle} />;
}

function RecentsCard({ spaces, onNavigate, onToggle }: PageContext) {
  const me = useSession().data;
  const state = useRecentsState(me?.id ?? "anon");
  const { items, pending, error, refetch } = useAllJobs(spaces, true, 100);
  const { pathname } = useLocation();
  const visible = useVisibleTools();
  const actions = useJobActions();

  const jobs = useMemo(() => items.map((i) => i.job), [items]);
  const spaceOf = useMemo(() => new Map(spaces.map((s) => [s.id, s])), [spaces]);

  const open = matchPath("/spaces/:spaceId/jobs/:jobId", pathname)?.params.jobId;
  const openJobId = open && open !== "new" && open !== "all" ? open : null;
  const openJob = useMemo(() => jobs.find((j) => j.id === openJobId), [jobs, openJobId]);

  // The open job is read: mark it at its latest change, including while it finishes in front of the person.
  const { markSeen, lastSeen } = state;
  const openUpdatedAt = openJob?.updatedAt;
  useEffect(() => {
    if (openJobId && openUpdatedAt) markSeen(openJobId, openUpdatedAt);
  }, [openJobId, openUpdatedAt, markSeen]);

  // Someone else's waiting job is live here, saying who it waits for, not "Needs you" (jobs.md §4).
  const waitingOf = useWaitingFor(spaces, jobs);
  const bare = useMemo<RecentSignals>(
    () => signalsFor(jobs, lastSeen, undefined, (job) => waitingOf(job) !== undefined),
    [jobs, lastSeen, waitingOf],
  );
  const held = useSeenHold(bare.unread, jobs);
  const signals = useMemo<RecentSignals>(() => ({ ...bare, seen: held }), [bare, held]);

  const known = useMemo(() => new Set(spaces.map((s) => s.id)), [spaces]);
  const chosen = useMemo(() => activeSpaces(state.storedSpaces, known), [state.storedSpaces, known]);
  const spaceOptions = useMemo<SpaceOption[]>(
    () => spaces.map((s) => ({ id: s.id, name: s.name, emoji: emojiOf(s) })),
    [spaces],
  );

  // The wide list once; `allRows` ignores the space filter so a filter that matches nothing keeps its heading.
  const allRows = useMemo(
    () => selectRecent(jobs, signals, RECENT_LIMIT, state.pins),
    [jobs, signals, state.pins],
  );
  // Filtered BEFORE selection, so the chosen spaces' jobs (and the person's own, with "Assigned to me") get the
  // same live-first order, cap and pins.
  const { mine } = state;
  const myId = me?.id;
  const scoped = useMemo(
    () => filterAssignedTo(filterBySpace(jobs, chosen), myId, mine),
    [jobs, chosen, myId, mine],
  );
  const scopedRows = useMemo(
    () => (chosen.size === 0 && !mine ? allRows : selectRecent(scoped, signals, RECENT_LIMIT, state.pins)),
    [allRows, chosen, mine, scoped, signals, state.pins],
  );
  // App jobs are left out the same way, before selection, so the person's own jobs fill the room they leave.
  const { hideApps } = state;
  const recentRows = useMemo(
    () =>
      hideApps ? selectRecent(filterOutApps(scoped, true), signals, RECENT_LIMIT, state.pins) : scopedRows,
    [hideApps, scoped, scopedRows, signals, state.pins],
  );
  const rows = useMemo(() => rowsFor(recentRows, state.face), [recentRows, state.face]);
  // What the hint counts: the app rows this face would have shown.
  const hiddenApps = useMemo(
    () => (hideApps ? countAppRows(rowsFor(scopedRows, state.face), scoped) : 0),
    [hideApps, scopedRows, state.face, scoped],
  );
  const shadow = useMemo(() => shadowJob(rows, openJob), [rows, openJob]);

  // Keep the open row in sight when it changes: only the list scrolls, and only when the row is clipped.
  const listRef = useRef<HTMLDivElement>(null);
  const activeId = useRecentNavigation(
    rows.map((row) => row.job),
    openJobId,
    !pending,
  );
  const shadowId = shadow?.id ?? null;
  useLayoutEffect(() => {
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>("[data-recent-active]");
    if (!list || !row) return;
    const listBox = list.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    if (rowBox.top < listBox.top) list.scrollTop -= listBox.top - rowBox.top;
    else if (rowBox.bottom > listBox.bottom) list.scrollTop += rowBox.bottom - listBox.bottom;
  }, [activeId, shadowId]);

  const canArchive = useCallback(
    (spaceId: string) => {
      const space = spaceOf.get(spaceId);
      return Boolean(me && space && canUse("jobs.archive", { me, space, visible }));
    },
    [me, spaceOf, visible],
  );

  const live = recentRows.filter((r) => r.state !== null).length;
  const label = state.face === "live" ? "Live" : "Recent";
  const filterNames = spaceOptions
    .filter((s) => chosen.has(s.id))
    .map((s) => s.name)
    .join(", ");
  const spaceSummary =
    chosen.size === 0
      ? null
      : chosen.size === 1
        ? (spaceOptions.find((s) => chosen.has(s.id))?.name ?? "1 space")
        : `${chosen.size} spaces`;
  const filterSummary = [mine ? "assigned to me" : null, spaceSummary].filter(Boolean).join(" in ") || null;
  const toggleSpace = (id: string) => {
    const next = new Set(chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    // In the popover's order, so the stored choice reads like the list.
    state.setStoredSpaces(spaceOptions.map((s) => s.id).filter((s) => next.has(s)));
  };
  const resetSpaces = () => state.setStoredSpaces([]);
  const resetFilters = () => {
    resetSpaces();
    state.setMine(false);
  };

  const nothing = allRows.length === 0 && !shadow;

  return (
    <div className="flex h-full min-h-0 flex-col p-2">
      {/* A card on the frame; `data-surface` tells its rows' selection pill to use the well. */}
      <section
        data-recent-jobs=""
        data-recent-face={state.face}
        data-surface="sheet"
        aria-label={filterSummary ? `${label} · ${filterSummary}` : label}
        className="relative flex min-h-0 flex-1 flex-col rounded-lg border border-line bg-frame/92 p-2 pb-10 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] coarse:pb-13"
      >
        <div className="flex h-7 shrink-0 items-stretch coarse:h-11">
          <h2 className={`flex h-full min-w-0 grow items-center ${SLOT_GUTTER} pr-1`}>
            <span className={`min-w-0 grow truncate ${SLOT_TEXT_PAD} ${LABEL_CLASS}`}>{label}</span>
            <span
              className={`shrink-0 font-mono text-micro tabular-nums ${
                live > 0 ? "text-accent-deep" : "text-ink-subtle"
              }`}
            >
              {state.face === "live" ? live : live > 0 ? `${live} live` : rows.length}
            </span>
          </h2>
          {/* The space filter and the other face, beside the fold. Under a coarse pointer each grows to the
              44px touch floor. */}
          <span className="flex shrink-0 items-center pr-1 coarse:[&_button]:size-11 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:p-1 [&_svg]:size-3.5">
            <RecentsFilter
              spaces={spaceOptions}
              selected={chosen}
              onToggle={toggleSpace}
              mine={mine}
              onMineChange={state.setMine}
              onReset={resetFilters}
              summary={filterSummary}
            />
            <PanelIconButton
              label={state.face === "live" ? "Show recent" : "Live only"}
              pressed={state.face === "recent"}
              onClick={state.toggleFace}
            >
              <ClockIcon aria-hidden="true" />
            </PanelIconButton>
            <PanelIconButton
              label={hideApps ? "Show app jobs" : "Hide app jobs"}
              pressed={hideApps}
              onClick={() => state.setHideApps(!hideApps)}
            >
              <AppJobsIcon hidden={hideApps} />
            </PanelIconButton>
            <PanelIconButton label="Fold the recent jobs column" onClick={() => onToggle?.()}>
              <ChevronRightIcon aria-hidden="true" />
            </PanelIconButton>
          </span>
        </div>
        {/* An active filter is ALWAYS on screen: a chip for each, which is also the one-tap way to clear it. */}
        {filterSummary ? (
          <div data-recent-filter-summary="" className="flex min-w-0 shrink-0 flex-wrap gap-1 px-1 pb-1 pt-1">
            {mine ? (
              <FilterChip
                label="Showing jobs assigned to me. Show everyone's jobs"
                onClick={() => state.setMine(false)}
              >
                Assigned to me
              </FilterChip>
            ) : null}
            {spaceSummary ? (
              <FilterChip label={`Showing ${filterNames}. Show all spaces`} onClick={resetSpaces}>
                {filterNames}
              </FilterChip>
            ) : null}
          </div>
        ) : null}
        {pending ? (
          <RowsSkeleton label="Loading recent jobs" />
        ) : error && jobs.length === 0 ? (
          <ErrorBlock error={error} onRetry={() => void refetch()} />
        ) : nothing ? (
          <p className="px-3 pb-2 pt-0.5 text-micro text-ink-subtle">
            No jobs yet. Start one and it shows up here.
          </p>
        ) : (
          <>
            {rows.length > 0 || shadow ? (
              <div
                ref={listRef}
                data-recent-list=""
                className="sidebar-scroll min-h-0 flex-1 overflow-y-auto pb-1 coarse:pb-4"
              >
                <TravellingIndicator selector="[data-recent-active]" />
                <ul className="list-none">
                  {shadow ? (
                    <li>
                      <ShadowRow
                        job={shadow}
                        active={activeId === shadow.id}
                        space={spaceOf.get(shadow.spaceId) ?? (spaces[0] as Space)}
                        to={jobPath(shadow)}
                        onNavigate={onNavigate}
                      />
                    </li>
                  ) : null}
                  {rows.map((row) => {
                    const space = spaceOf.get(row.job.spaceId);
                    if (!space) return null;
                    return (
                      <li key={row.job.id}>
                        <RecentRow
                          job={row.job}
                          space={space}
                          state={row.state}
                          waiting={waitingOf(row.job)}
                          pinned={row.pinned}
                          active={row.job.id === activeId}
                          to={jobPath(row.job)}
                          actions={actions}
                          canArchive={canArchive(row.job.spaceId)}
                          onPinnedChange={(next) => state.setJobPinned(row.job.id, next)}
                          onNavigate={onNavigate}
                        />
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}
            {rows.length === 0 && mine ? (
              // Nothing is assigned to the person (in the chosen spaces); the chip above turns it off.
              <p data-recent-mine-empty="" className="px-3 pb-2 pt-0.5 text-micro text-ink-subtle">
                {state.face === "live"
                  ? `Nothing assigned to you is live${spaceSummary ? ` in ${spaceSummary}` : ""}.`
                  : `No jobs assigned to you${spaceSummary ? ` in ${spaceSummary}` : ""}.`}
              </p>
            ) : rows.length === 0 && hiddenApps > 0 ? (
              // Everything left was app work: say so rather than leave the card blank; the hint below shows it.
              <p className="px-3 pb-2 pt-0.5 text-micro text-ink-subtle">
                {state.face === "live" ? "Nothing of yours is live." : "No jobs of your own here."}
              </p>
            ) : rows.length === 0 && filterSummary ? (
              // A filter that matches nothing says so; the chip above is the way back to every space.
              <p className="px-3 pb-2 pt-0.5 text-micro text-ink-subtle">
                {state.face === "live"
                  ? `Nothing live in ${filterSummary}.`
                  : `No recent jobs in ${filterSummary}.`}
              </p>
            ) : rows.length === 0 ? (
              <p className="px-3 pb-2 pt-0.5 text-micro text-ink-subtle">Nothing live right now.</p>
            ) : null}
            {hiddenApps > 0 ? (
              <p
                data-recent-apps-hidden=""
                className="flex shrink-0 items-center gap-1 px-3 pt-1 text-micro text-ink-subtle"
              >
                <span className="min-w-0 truncate">
                  {hiddenApps === 1 ? "1 app job hidden" : `${hiddenApps} app jobs hidden`}
                </span>
                <button
                  type="button"
                  onClick={() => state.setHideApps(false)}
                  className="shrink-0 rounded-[6px] px-1 font-medium text-ink-muted transition-colors duration-100 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 coarse:min-h-11 coarse:px-2"
                >
                  Show
                </button>
              </p>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
