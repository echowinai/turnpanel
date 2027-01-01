import {
  CheckIcon,
  ClipboardDocumentIcon,
  Cog6ToothIcon,
  MagnifyingGlassIcon,
  PencilIcon,
  PlusIcon,
  WindowIcon,
} from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { usePublicAddress } from "../api/public-address";
import type { RailMarkers } from "../api/stream-events";
import { spaceOpenPath } from "../apps/home";
import { isAdminRole, type Me } from "../auth/session";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { Tip } from "../design/tip";
import { toast } from "../design/toast";
import { directorStateWords, useDirector } from "../director/useDirector";
import { inboxLabel, useInboxCounts } from "../inbox/counts";
import { InboxGlyph } from "../inbox/InboxGlyph";
import { inDesktopShell } from "../shell/desktop";
import { bindingAvailable, isMac, shortcut } from "../shell/shortcuts";
import { openInNewWindow } from "../shell/window-chrome";
import "../sidebar/sidebar.css";
import { writeClipboard } from "../design/clipboard";
import { TravellingIndicator } from "../sidebar/TravellingIndicator";
import { spacePath } from "../spaces/sections";
import { mcpAddress } from "../workspace/mcp-address";
import { arrange, moveSpace, type RailLayout, toLayout } from "./layout";
import { Marker, markerFor } from "./markers";
import { NAV_TILE, SpaceTile } from "./SpaceTile";
import { useRailScroll } from "./useRailScroll";
import { WorkspaceMenu } from "./WorkspaceMenu";

export interface RailProps {
  /** Every space the person can reach. */
  spaces: Space[];
  /** The person's saved order (`rail.layout.get`). Without it the server's order is used. */
  layout?: RailLayout;
  /** Saves a new arrangement (`rail.layout.set`). Without it the rail can't be rearranged. */
  onLayoutChange?: (next: RailLayout) => void;
  markers: RailMarkers;
  selectedId: string | undefined;
  me: Me;
  /** The drawer form for phones: names beside the tiles, every space listed. */
  expanded?: boolean;
  onSearch: () => void;
  /** Left out when there is nothing to sign out of (your own computer in Personal). */
  onSignOut?: (() => void) | undefined;
  /** Called after any navigation, so a drawer can close. */
  onNavigate?: () => void;
  /**
   * Opens the New space dialog: a "+" tile after the last space, always shown (ticket #161). Left out for someone
   * who can't create spaces, so the tile isn't there.
   */
  onNewSpace?: (() => void) | undefined;
}

/** The rail of spaces (screens.md §1). */
export function Rail({
  spaces,
  layout = { order: [], more: [] },
  onLayoutChange,
  markers,
  selectedId,
  me,
  expanded = false,
  onSearch,
  onSignOut,
  onNavigate,
  onNewSpace,
}: RailProps) {
  const navigate = useNavigate();
  const base = usePublicAddress().url;
  const [editing, setEditing] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const canEdit = !expanded && Boolean(onLayoutChange);

  const saved = arrange(spaces, layout);
  const ordered = [...saved.rail, ...saved.more];
  const superSpace = isAdminRole(me.role) ? spaces.find((s) => s.kind === "super") : undefined;
  const activeIndex =
    selectedId === superSpace?.id ? -1 : ordered.findIndex((space) => space.id === selectedId);
  const scroll = useRailScroll(selectedId, activeIndex, editing);
  const focusedHandle = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    if (!focusedHandle.current) return;
    const handle = focusedHandle.current;
    focusedHandle.current = null;
    handle.focus({ preventScroll: true });
    scroll.reveal(handle);
  });

  const apply = (id: string, targetId: string | null) => {
    const arranged = { rail: ordered, more: [] };
    const next = moveSpace(arranged, id, "rail", targetId);
    if (next !== arranged) onLayoutChange?.(toLayout(next));
  };

  const endDrag = useCallback(() => {
    scroll.stopDragScroll();
    setDragId(null);
    setOverId(null);
  }, [scroll.stopDragScroll]);

  const dropOn = (targetId: string | null) => {
    endDrag();
    if (dragId) apply(dragId, targetId);
  };

  // Arrange and Done are different buttons, so focus follows from one to the other when it was on the first.
  const arrangeToggle = useRef<HTMLDivElement | null>(null);
  const focusToggle = useRef(false);
  useLayoutEffect(() => {
    if (!focusToggle.current) return;
    focusToggle.current = false;
    arrangeToggle.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, [editing]);
  const toggleArranging = (on: boolean) => {
    focusToggle.current = Boolean(arrangeToggle.current?.contains(document.activeElement));
    setEditing(on);
    endDrag();
  };
  const stopArranging = useCallback(() => {
    focusToggle.current = Boolean(arrangeToggle.current?.contains(document.activeElement));
    setEditing(false);
    endDrag();
  }, [endDrag]);

  // Esc leaves arrange mode, unless it was meant for a dialog or menu above the rail. A tooltip's own Esc (Done's,
  // which has focus) still counts, so one press is enough.
  useEffect(() => {
    if (!editing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]')) return;
      stopArranging();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, stopArranging]);

  // Reset is a quiet link apart from Done, off while there is nothing to reset, and a toast can undo it.
  const customOrder = layout.order.length > 0 || layout.more.length > 0;
  const resetOrder = () => {
    const before = layout;
    onLayoutChange?.({ order: [], more: [] });
    toast({
      title: "Space order reset",
      action: { label: "Undo", run: () => onLayoutChange?.(before) },
    });
  };
  /** While arranging, everything that isn't a space fades and stops taking clicks and focus. */
  const muted = editing ? { inert: true, "data-arrange-muted": "" } : {};
  /** The same for a group that keeps its children in the rail's own flex column (a `contents` wrapper). */
  const mutedKids = editing ? { inert: true, "data-arrange-muted": "children" } : {};

  const menuFor = (space: Space): ContextMenuNodes => {
    return [
      canEdit && {
        kind: "action",
        id: "arrange",
        label: "Arrange spaces",
        icon: PencilIcon,
        onSelect: () => setEditing(true),
      },
      inDesktopShell() && {
        kind: "action",
        id: "window",
        label: "Open in new window",
        icon: WindowIcon,
        onSelect: () => {
          void openInNewWindow(spaceOpenPath(space.id)).catch((e: unknown) =>
            toast({ title: "Couldn't open a new window", body: String(e), tone: "error" }),
          );
        },
      },
      { kind: "separator" },
      {
        kind: "action",
        id: "settings",
        label: "Space settings",
        icon: Cog6ToothIcon,
        onSelect: () => {
          navigate(spacePath(space.id, "settings"));
          onNavigate?.();
        },
      },
      {
        kind: "action",
        id: "mcp",
        label: "Copy MCP address",
        icon: ClipboardDocumentIcon,
        onSelect: () => {
          const address = mcpAddress(base, space.id);
          writeClipboard(address)
            .then(() => toast({ title: "MCP address copied", body: address, tone: "success" }))
            .catch(() => toast({ title: "Couldn't copy", body: address, tone: "error" }));
        },
      },
    ];
  };

  const tile = (space: Space) => (
    <SpaceTile
      key={space.id}
      space={space}
      marker={markerFor(space, markers)}
      selected={space.id === selectedId}
      expanded={expanded}
      onNavigate={onNavigate}
      editing={editing && space.kind !== "super"}
      menu={space.kind !== "super" ? () => menuFor(space) : undefined}
      dnd={{
        dragging: dragId === space.id,
        dropHere: overId === space.id,
        onDragStart: setDragId,
        onDragEnd: endDrag,
        onDragOver: setOverId,
        onDrop: dropOn,
        onMove: (id, delta) => {
          const list = ordered;
          const at = list.findIndex((s) => s.id === id);
          const target = list[at + delta];
          if (!target) return;
          // Moving down means landing after the neighbour, which is in front of the one beyond it.
          const before = delta === -1 ? target.id : (list[at + 2]?.id ?? null);
          focusedHandle.current =
            document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
          apply(id, before);
        },
      }}
    />
  );

  return (
    <nav
      aria-label="Spaces"
      className={
        expanded
          ? "space-rail flex h-full w-full flex-col bg-rail px-2 py-2"
          : `space-rail relative flex h-full w-14 shrink-0 flex-col bg-transparent sm:mb-2 sm:h-[calc(100%-0.5rem)] sm:w-18 ${editing ? "is-arranging" : ""}`
      }
    >
      <div className={`flex shrink-0 flex-col gap-1 ${expanded ? "" : "items-center"}`} {...muted}>
        <InboxTile expanded={expanded} onNavigate={onNavigate} />
        <DirectorTile expanded={expanded} onNavigate={onNavigate} markers={markers} />
      </div>
      {editing ? (
        <p className="rail-arrange-hint" aria-hidden="true">
          Drag to reorder
        </p>
      ) : null}
      <div
        className={`rail-scroll-frame relative min-h-0 ${expanded ? "my-1 flex-1" : ""}`}
        data-scroll-above={scroll.above || undefined}
        data-scroll-below={scroll.below || undefined}
      >
        <section
          ref={scroll.viewport}
          aria-label="Space list"
          tabIndex={scroll.above || scroll.below ? 0 : undefined}
          className="rail-scroll h-full overflow-x-hidden overflow-y-auto overscroll-y-contain"
          onScroll={scroll.measure}
          onFocus={(event) => scroll.reveal(event.target)}
          onDragOver={
            dragId
              ? (event) => {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  scroll.dragNearEdge(event.clientY);
                }
              : undefined
          }
          onDragLeave={
            dragId
              ? (event) => {
                  if (
                    !(event.relatedTarget instanceof Node) ||
                    !event.currentTarget.contains(event.relatedTarget)
                  ) {
                    scroll.stopDragScroll();
                  }
                }
              : undefined
          }
          onDrop={
            dragId
              ? (event) => {
                  if (!event.defaultPrevented) dropOn(null);
                }
              : undefined
          }
        >
          <ul
            ref={scroll.list}
            // Match the gap between tiles at both ends of the scrolling list.
            className={`relative flex flex-col ${expanded ? "gap-2" : "items-center gap-1 py-1"}`}
          >
            {!expanded ? <TravellingIndicator selector="[data-rail-selected]" /> : null}
            {/* Computer next: the machine itself, above every space it hosts, at the same spacing as they are. */}
            {superSpace ? (
              <li key={superSpace.id} className={expanded ? "w-full" : "relative"} {...muted}>
                {tile(superSpace)}
              </li>
            ) : null}
            {ordered.map((space) => (
              <li key={space.id} className={expanded ? "w-full" : "relative"}>
                {tile(space)}
              </li>
            ))}
          </ul>
        </section>
      </div>

      <div
        className={`rail-tools flex w-full shrink-0 flex-col pb-2 ${expanded ? "gap-2 pt-2" : "grow items-center gap-1"}`}
      >
        {onNewSpace ? (
          <div className="contents" {...mutedKids}>
            <NewSpaceTile
              expanded={expanded}
              onClick={() => {
                onNewSpace();
                onNavigate?.();
              }}
            />
          </div>
        ) : null}
        {!expanded ? <div className="grow" /> : null}
        {canEdit && editing ? (
          <div
            ref={arrangeToggle}
            className="rail-arrange-actions flex shrink-0 flex-col items-center gap-0.5 py-1"
          >
            <Tip label="Done arranging">
              <button
                type="button"
                aria-label="Done arranging"
                aria-pressed={true}
                data-rail-tile=""
                onClick={stopArranging}
                className="rail-arrange-done inline-flex h-8 w-12 items-center justify-center gap-1 rounded-full bg-primary text-micro font-semibold text-primary-content outline-none focus-visible:ring-2 focus-visible:ring-splash focus-visible:ring-offset-2 focus-visible:ring-offset-rail sm:w-15"
              >
                <CheckIcon aria-hidden="true" className="hidden size-3.5 stroke-[2.5] sm:block" />
                Done
              </button>
            </Tip>
            <button
              type="button"
              disabled={!customOrder}
              onClick={resetOrder}
              title={
                customOrder
                  ? "Put the spaces back in their default order"
                  : "The spaces are in their default order"
              }
              className="rail-arrange-reset rounded-sm px-1 py-0.5 text-[11px] leading-tight text-ink-muted underline underline-offset-2 outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-splash disabled:cursor-default disabled:no-underline disabled:opacity-50 disabled:hover:text-ink-muted"
            >
              Reset order
            </button>
          </div>
        ) : null}
        {canEdit && !editing ? (
          <div ref={arrangeToggle} className="rail-tool-row flex h-10 shrink-0 items-center justify-center">
            <Tip label="Arrange spaces">
              <button
                type="button"
                aria-label="Arrange spaces"
                aria-pressed={false}
                data-rail-tile=""
                onClick={() => toggleArranging(true)}
                className={`${NAV_TILE} h-8 !gap-0 !py-0`}
              >
                <PencilIcon aria-hidden="true" className="size-4" />
              </button>
            </Tip>
          </div>
        ) : null}
        <div className="contents" {...mutedKids}>
          {expanded ? <hr className="my-1 w-8 border-0 border-t border-line" /> : null}
          <SearchButton expanded={expanded} onSearch={onSearch} />
          <WorkspaceMenu me={me} expanded={expanded} onSignOut={onSignOut} onNavigate={onNavigate} />
        </div>
      </div>
    </nav>
  );
}

/** A plain plus below the list, kept outside the scroller so it stays reachable. */
function NewSpaceTile({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  const icon = "flex shrink-0 items-center justify-center";
  if (expanded)
    return (
      <button
        type="button"
        aria-label="New space"
        title="New space"
        data-rail-new-space=""
        onClick={onClick}
        className="flex h-12 w-full items-center gap-3 rounded-sm px-3 text-ink-muted hover:bg-wash hover:text-ink"
      >
        <span className={`${icon} size-10`}>
          <PlusIcon aria-hidden="true" className="size-8" />
        </span>
        <span className="text-ui">New space</span>
      </button>
    );
  return (
    <Tip label="New space">
      <button
        type="button"
        aria-label="New space"
        title="New space"
        data-rail-tile=""
        data-rail-new-space=""
        onClick={onClick}
        className={`${NAV_TILE} group relative outline-none`}
      >
        <span className={`${icon} size-11 sm:size-12`}>
          <PlusIcon aria-hidden="true" className="size-8" />
        </span>
      </button>
    </Tip>
  );
}

/** The person's inbox across spaces, with unread counts in the accessible name. */
function InboxTile({ expanded, onNavigate }: { expanded: boolean; onNavigate?: (() => void) | undefined }) {
  const counts = useInboxCounts().data;
  const selected = useLocation().pathname === "/inbox";
  const label = inboxLabel("Inbox", counts);
  const icon = <InboxGlyph unread={Boolean(counts?.unread)} />;
  if (expanded)
    return (
      <Link
        to="/inbox"
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        data-rail-inbox=""
        title={label}
        onClick={() => onNavigate?.()}
        className={`flex h-12 w-full items-center gap-3 rounded-sm px-3 text-ink-muted hover:bg-wash hover:text-ink ${
          selected ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-ink" : ""
        }`}
      >
        <span className="flex size-10 shrink-0 items-center justify-center">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-ui">Inbox</span>
      </Link>
    );
  return (
    <Tip label={label}>
      <Link
        to="/inbox"
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        data-rail-tile=""
        data-rail-inbox=""
        data-rail-selected={selected ? "" : undefined}
        onClick={() => onNavigate?.()}
        className={`${NAV_TILE} group relative h-13 outline-none sm:h-14 ${selected ? "is-active" : ""}`}
      >
        <span className="sidebar-nav-icon flex size-8 shrink-0 items-center justify-center">{icon}</span>
      </Link>
    </Tip>
  );
}

function DirectorIcon() {
  const id = useId();
  return (
    <svg aria-hidden="true" viewBox="0 0 64 64" className="size-8 shrink-0">
      <defs>
        <radialGradient id={`${id}-face`} cx=".42" cy=".32" r=".7">
          <stop stopColor="#fff6a2" />
          <stop offset=".68" stopColor="#ffce48" />
          <stop offset="1" stopColor="#ff922d" />
        </radialGradient>
        <linearGradient id={`${id}-cap`} x1=".16" y1=".1" x2=".8" y2=".95">
          <stop stopColor="#c0acff" />
          <stop offset=".46" stopColor="#8b6aff" />
          <stop offset="1" stopColor="#5735c8" />
        </linearGradient>
        <linearGradient id={`${id}-brim`} x2="1" y2=".25">
          <stop stopColor="#7149e3" />
          <stop offset=".58" stopColor="#b69aff" />
          <stop offset="1" stopColor="#8163f8" />
        </linearGradient>
        <linearGradient id={`${id}-lens`} x1=".28" y1="0" x2=".68" y2=".94">
          <stop stopColor="#515183" />
          <stop offset=".5" stopColor="#26264e" />
          <stop offset="1" stopColor="#14152c" />
        </linearGradient>
      </defs>
      <circle cx="31" cy="36" r="26.5" fill={`url(#${id}-face)`} />
      <path d="M5 31C8 18 32 11 51 19L55 26Q30 22 5 34Z" fill="#c36528" opacity=".32" />
      <path d="M4 29C3 15 13 4 26 2.5C38 1 47 6 52 17Q25 16 5 32Z" fill={`url(#${id}-cap)`} />
      <path d="M5 31C4 19 13 5 27 2.4C19 6 17 16 19 25Z" fill="#452692" opacity=".32" />
      <path
        d="M11 16Q15 8 24 5"
        fill="none"
        stroke="#e2d9ff"
        strokeWidth="1.5"
        strokeLinecap="round"
        opacity=".65"
      />
      <path
        d="M34 5.5C35 9.3 36.5 10.4 40 10.8C36.4 12 35.5 13.4 35 17C33.9 13.5 32.4 12.5 29 12C32.6 10.8 33.5 9.4 34 5.5Z"
        fill="white"
      />
      <path d="M4 28Q29 14 58 19C68 21 59 26 51 25C33 22 19 25 5 32Z" fill="#322067" />
      <path d="M4 28C20 18 45 12 59 18Q62 19 62 21C44 18 23 21 4 28Z" fill={`url(#${id}-brim)`} />
      <path
        d="M22 23C36 19 51 18 61 21"
        fill="none"
        stroke="#83f4ff"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <g transform="rotate(-3 31 37)">
        <path
          d="M6 30Q16 28 28 30Q31 31 34 30Q46 28 56 30V34Q54 34 53.5 37C52.5 43 49 45 43 45Q34 45 33 36Q31 34 29 36Q28 45 19 45C13 45 9.5 43 8.5 37Q8 34 6 34Z"
          fill="#141329"
        />
        <path
          d="M11 32Q18 30.5 27 32Q28 43 19 43Q11 43 11 32ZM35 32Q44 30.5 51 32Q51 43 43 43Q34 43 35 32Z"
          fill={`url(#${id}-lens)`}
        />
        <path
          d="M13.5 37L18 32.5M37.5 37L42 32.5"
          fill="none"
          stroke="#c2dcff"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
      </g>
      <path
        d="M24 50.5C29 54.5 37 54 42 48.5"
        fill="none"
        stroke="#6c301d"
        strokeWidth="3.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Director, the organization admin's own agent (director.md section 11): under Inbox, pinned like it, and there only
 * where `director.get` says it is available. A solid dot (with a count past one) for what waits on the person in its
 * chat, the breathing glow while its turn runs. With Director off it opens the page's off state.
 */
function DirectorTile({
  expanded,
  onNavigate,
  markers,
}: {
  expanded: boolean;
  onNavigate?: (() => void) | undefined;
  markers: RailMarkers;
}) {
  const director = useDirector();
  const status = director.data;
  const refetch = director.refetch;
  const pathname = useLocation().pathname;
  const selected = pathname === "/director" || pathname.startsWith("/director/");
  // The stream tells the rail when the Director space needs someone or is working; the status follows.
  const streamed = status?.spaceId ? markers[status.spaceId] : undefined;
  const streamedAttention = streamed?.attention;
  const streamedRunning = streamed?.running;
  useEffect(() => {
    if (streamedAttention !== undefined || streamedRunning !== undefined) void refetch();
  }, [streamedAttention, streamedRunning, refetch]);
  if (!status?.available) return null;
  const marker = {
    attention: status.attention,
    running: status.state === "running",
    offline: false,
  };
  const label =
    marker.attention > 0
      ? `Director, ${marker.attention} waiting for you`
      : status.state === "running"
        ? "Director, working"
        : status.enabled
          ? `Director, ${directorStateWords(status).toLowerCase()}`
          : "Director";
  if (expanded)
    return (
      <Link
        to="/director"
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        data-rail-director=""
        onClick={() => onNavigate?.()}
        className={`flex h-12 w-full items-center gap-3 rounded-sm px-3 text-ink-muted hover:bg-wash hover:text-ink ${
          selected ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-ink" : ""
        }`}
      >
        <span className="flex size-10 shrink-0 items-center justify-center">
          <DirectorIcon />
        </span>
        <span className="min-w-0 flex-1 truncate text-ui">Director</span>
        <Marker marker={marker} />
      </Link>
    );
  return (
    <Tip label={label}>
      <Link
        to="/director"
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        data-rail-tile=""
        data-rail-director=""
        data-rail-selected={selected ? "" : undefined}
        onClick={() => onNavigate?.()}
        className={`${NAV_TILE} group relative h-13 outline-none sm:h-14 ${selected ? "is-active" : ""}`}
      >
        <DirectorIcon />
        <Marker marker={marker} compact />
      </Link>
    </Tip>
  );
}

function SearchButton({ expanded, onSearch }: { expanded: boolean; onSearch: () => void }) {
  const keys = shortcut("spaceSearch")
    .keys.filter(bindingAvailable)
    .map((binding) =>
      binding.replace(/^Mod(?=\+)/, isMac() ? "Meta" : "Control").replace(/\bCtrl(?=\+)/, "Control"),
    )
    .join(" ");
  const button = expanded ? (
    <button
      type="button"
      aria-label="Search spaces"
      aria-keyshortcuts={keys || undefined}
      onClick={onSearch}
      className="flex h-12 w-full items-center gap-3 rounded-sm px-3 text-ink-muted hover:bg-wash hover:text-ink"
    >
      <span className="flex size-10 shrink-0 items-center justify-center">
        <MagnifyingGlassIcon aria-hidden="true" className="size-8" />
      </span>
      <span className="text-ui">Search</span>
    </button>
  ) : (
    <button
      type="button"
      aria-label="Search spaces"
      aria-keyshortcuts={keys || undefined}
      onClick={onSearch}
      data-rail-tile=""
      className={`${NAV_TILE} rail-search group relative outline-none`}
    >
      <span className="sidebar-nav-icon flex size-8 shrink-0 items-center justify-center">
        <MagnifyingGlassIcon aria-hidden="true" className="size-8" />
      </span>
      <span className="sidebar-nav-label hidden w-full text-center text-micro leading-none sm:block">
        Search
      </span>
    </button>
  );
  return expanded ? button : <Tip label="Search spaces (Alt+S)">{button}</Tip>;
}
