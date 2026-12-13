import {
  Bars3Icon,
  CheckIcon,
  ChevronRightIcon,
  ClipboardDocumentIcon,
  Cog6ToothIcon,
  InboxIcon,
  MagnifyingGlassIcon,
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
import { InboxBadge, inboxLabel, useInboxCounts } from "../inbox/counts";
import { inDesktopShell } from "../shell/desktop";
import { bindingAvailable, isMac, shortcut } from "../shell/shortcuts";
import { openInNewWindow } from "../shell/window-chrome";
import "../sidebar/sidebar.css";
import { writeClipboard } from "../design/clipboard";
import { TravellingIndicator } from "../sidebar/TravellingIndicator";
import { spacePath } from "../spaces/sections";
import { mcpAddress } from "../workspace/mcp-address";
import { DragIndicatorIcon } from "./DragIndicatorIcon";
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
   * v1's toggle at the top of the rail (menu glyph while the panel shows, a chevron while it is tucked away).
   * Without `onTogglePanel` the row is left out.
   */
  panelVisible?: boolean;
  onTogglePanel?: () => void;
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
  panelVisible = true,
  onTogglePanel,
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
        icon: DragIndicatorIcon,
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
      {!expanded && onTogglePanel ? (
        <div className="rail-tool-row flex h-10 shrink-0 items-center justify-center" {...muted}>
          <Tip label={panelVisible ? "Hide sidebar" : "Show sidebar"}>
            <button
              type="button"
              onClick={onTogglePanel}
              aria-label={panelVisible ? "Hide sidebar" : "Show sidebar"}
              aria-expanded={panelVisible}
              className={`${NAV_TILE} h-8 !flex-row !gap-0 !py-0`}
            >
              {panelVisible ? (
                <Bars3Icon className="size-4" aria-hidden="true" />
              ) : (
                <ChevronRightIcon className="size-4" aria-hidden="true" />
              )}
            </button>
          </Tip>
        </div>
      ) : null}
      <div
        className={`flex shrink-0 flex-col ${expanded ? "gap-1" : "items-center"} ${!expanded && !onTogglePanel ? "pt-2" : ""}`}
        {...muted}
      >
        <InboxTile expanded={expanded} onNavigate={onNavigate} />
        <DirectorTile expanded={expanded} onNavigate={onNavigate} markers={markers} />
      </div>
      {editing ? (
        <p className="rail-arrange-hint" aria-hidden="true">
          Drag to reorder
        </p>
      ) : null}
      <div
        className={`rail-scroll-frame relative min-h-0 flex-1 ${expanded ? "my-1" : ""}`}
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
            // The collapsed rail pads its ends so the selected halo and a marker's glow, which reach past a
            // tile's box, aren't clipped by the scroller on the first and last space.
            className={`relative flex flex-col ${expanded ? "gap-2" : "items-center gap-1 py-2"}`}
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
        className={`rail-tools flex w-full shrink-0 flex-col pb-2 ${expanded ? "gap-2 pt-2" : "items-center gap-1"}`}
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
                <DragIndicatorIcon aria-hidden="true" className="size-4" />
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

/**
 * New space at the end of the spaces: a dashed circle with a plus, the size of a space's icon, so it reads as the
 * next space rather than a tool. Never hidden behind hover, and a full tile to tap in the phone drawer.
 */
function NewSpaceTile({ expanded, onClick }: { expanded: boolean; onClick: () => void }) {
  const ring =
    "flex shrink-0 items-center justify-center rounded-full border border-dashed border-ink-subtle/50 text-ink-subtle transition-colors duration-100 group-hover:border-ink-muted group-hover:text-ink";
  if (expanded)
    return (
      <button
        type="button"
        aria-label="New space"
        title="New space"
        data-rail-new-space=""
        onClick={onClick}
        className="group flex h-12 w-full items-center gap-3 rounded-sm px-3 text-ink-muted hover:bg-wash hover:text-ink"
      >
        <span className={`${ring} size-10`}>
          <PlusIcon aria-hidden="true" className="size-5" />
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
        <span className={`${ring} size-11 sm:size-12`}>
          <PlusIcon aria-hidden="true" className="size-5" />
        </span>
      </button>
    </Tip>
  );
}

/** The person's inbox across spaces, with its unread count; the badge turns the attention colour for anything urgent. */
function InboxTile({ expanded, onNavigate }: { expanded: boolean; onNavigate?: (() => void) | undefined }) {
  const counts = useInboxCounts().data;
  const selected = useLocation().pathname === "/inbox";
  const label = inboxLabel("Inbox", counts);
  if (expanded)
    return (
      <Link
        to="/inbox"
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        data-rail-inbox=""
        onClick={() => onNavigate?.()}
        className={`flex h-12 w-full items-center gap-3 rounded-sm px-3 text-ink-muted hover:bg-wash hover:text-ink ${
          selected ? "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-ink" : ""
        }`}
      >
        <span className="flex size-10 shrink-0 items-center justify-center">
          <InboxIcon aria-hidden="true" className="size-6" />
        </span>
        <span className="min-w-0 flex-1 truncate text-ui">Inbox</span>
        <InboxBadge counts={counts} />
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
        <span className="sidebar-nav-icon flex size-5 shrink-0 items-center justify-center">
          <InboxIcon aria-hidden="true" className="size-5" />
        </span>
        <span className="sidebar-nav-label hidden w-full text-center text-micro leading-none sm:block">
          Inbox
        </span>
        <InboxBadge counts={counts} className="absolute right-0.5 top-0.5 sm:right-1" />
      </Link>
    </Tip>
  );
}

function DirectorIcon() {
  const gradient = useId();
  return (
    <svg aria-hidden="true" viewBox="0 0 32 32" className="size-7 shrink-0">
      <defs>
        <linearGradient id={gradient} x1="0%" y1="0%" x2="85%" y2="100%">
          <stop stopColor="var(--color-accent-deep)" />
          <stop offset=".48" stopColor="var(--color-splash-ink)" />
          <stop offset="1" stopColor="var(--color-indigo)" />
        </linearGradient>
      </defs>
      <circle cx="16" cy="16" r="16" fill={`url(#${gradient})`} />
      <path
        d="M16 3.5v2M16 26.5v2M3.5 16h2M26.5 16h2"
        stroke="var(--color-rail)"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <g fill="var(--color-rail)" stroke="var(--color-rail)" strokeLinejoin="round">
        <path d="M24 8 19.5 19.5 12.5 12.5Z" />
        <path d="M8 24 12.5 12.5 19.5 19.5Z" opacity=".62" />
      </g>
      <circle cx="16" cy="16" r="2" fill={`url(#${gradient})`} />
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
  const selected = useLocation().pathname === "/director";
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
        <span className="sidebar-nav-label hidden w-full text-center text-micro leading-none sm:block">
          Director
        </span>
        <Marker marker={marker} className="absolute right-0.5 top-0.5 sm:right-1" />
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
        <MagnifyingGlassIcon aria-hidden="true" className="size-6" />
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
      <span className="sidebar-nav-icon flex size-5 shrink-0 items-center justify-center">
        <MagnifyingGlassIcon aria-hidden="true" className="size-5" />
      </span>
      <span className="sidebar-nav-label hidden w-full text-center text-micro leading-none sm:block">
        Search
      </span>
    </button>
  );
  return expanded ? button : <Tip label="Search pages and spaces (Ctrl or Cmd + P)">{button}</Tip>;
}
