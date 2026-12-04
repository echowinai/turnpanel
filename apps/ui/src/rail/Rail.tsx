import {
  AdjustmentsHorizontalIcon,
  ArrowUturnLeftIcon,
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
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { usePublicAddress } from "../api/public-address";
import type { RailMarkers } from "../api/stream-events";
import { spaceOpenPath } from "../apps/home";
import { isAdminRole, type Me } from "../auth/session";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { Tip } from "../design/tip";
import { toast } from "../design/toast";
import { InboxBadge, inboxLabel, useInboxCounts } from "../inbox/counts";
import { inDesktopShell } from "../shell/desktop";
import { bindingAvailable, isMac, shortcut } from "../shell/shortcuts";
import { openInNewWindow } from "../shell/window-chrome";
import "../sidebar/sidebar.css";
import { writeClipboard } from "../design/clipboard";
import { TravellingIndicator } from "../sidebar/TravellingIndicator";
import { spacePath } from "../spaces/sections";
import { mcpAddress } from "../workspace/mcp-address";
import { arrange, moveSpace, type RailLayout, toLayout } from "./layout";
import { markerFor } from "./markers";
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

  const menuFor = (space: Space): ContextMenuNodes => {
    return [
      canEdit && {
        kind: "action",
        id: "arrange",
        label: "Arrange spaces",
        icon: AdjustmentsHorizontalIcon,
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
          : "space-rail chrome-inner-corner relative flex h-full w-14 shrink-0 flex-col bg-rail sm:mb-2 sm:h-[calc(100%-0.5rem)] sm:w-18 sm:rounded-br-lg"
      }
    >
      {!expanded && onTogglePanel ? (
        <div className="rail-tool-row flex h-10 shrink-0 items-center justify-center">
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
      <div className={`flex shrink-0 justify-center ${!expanded && !onTogglePanel ? "pt-2" : ""}`}>
        <InboxTile expanded={expanded} onNavigate={onNavigate} />
      </div>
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
              <li key={superSpace.id} className={expanded ? "w-full" : "relative"}>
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
          <NewSpaceTile
            expanded={expanded}
            onClick={() => {
              onNewSpace();
              onNavigate?.();
            }}
          />
        ) : null}
        {canEdit ? (
          <div className="rail-tool-row flex h-10 shrink-0 items-center justify-center">
            <Tip label={editing ? "Done arranging" : "Arrange spaces"}>
              <button
                type="button"
                aria-label={editing ? "Done arranging" : "Arrange spaces"}
                aria-pressed={editing}
                data-rail-tile=""
                onClick={() => {
                  setEditing((e) => !e);
                  endDrag();
                }}
                className={`${NAV_TILE} h-8 !gap-0 !py-0 ${editing ? "!w-6 is-active" : ""}`}
              >
                {editing ? (
                  <CheckIcon aria-hidden="true" className="size-4 text-splash-ink" />
                ) : (
                  <AdjustmentsHorizontalIcon aria-hidden="true" className="size-4" />
                )}
              </button>
            </Tip>
            {editing ? (
              <Tip label="Reset space order">
                <button
                  type="button"
                  aria-label="Reset space order"
                  onClick={() => onLayoutChange?.({ order: [], more: [] })}
                  className={`${NAV_TILE} h-8 !w-6 !gap-0 !py-0`}
                >
                  <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
                </button>
              </Tip>
            ) : null}
          </div>
        ) : null}
        {expanded ? <hr className="my-1 w-8 border-0 border-t border-line" /> : null}
        <SearchButton expanded={expanded} onSearch={onSearch} />
        <WorkspaceMenu me={me} expanded={expanded} onSignOut={onSignOut} onNavigate={onNavigate} />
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
