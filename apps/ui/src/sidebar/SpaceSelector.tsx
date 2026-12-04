import { ChevronRightIcon } from "@heroicons/react/16/solid";
import {
  Bars3Icon,
  ChevronUpDownIcon,
  Cog6ToothIcon,
  PencilSquareIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import type { Space } from "@turnpanel/api";
import {
  type DragEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useNavigate } from "react-router";
import type { RailMarkers } from "../api/stream-events";
import { spaceOpenPath } from "../apps/home";
import { useSignInMethods } from "../auth/turnpanel";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { OrgLogo } from "../design/org-logo";
import { useRowMenu } from "../design/row-menu";
import { splashStyle, swatchFor } from "../design/splash";
import { m, springs } from "../motion";
import { arrange, moveSpace, type RailLayout, toLayout } from "../rail/layout";
import { markerFor } from "../rail/markers";
import { glyphKind, SpaceIconContent } from "../rail/SpaceTile";
import { spacePath } from "../spaces/sections";

/** The space's tile: its emoji (or first letter) on the splash tint, 14px corners. */
const TILE =
  "mr-2 flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-[color-mix(in_oklab,var(--color-splash)_12%,var(--color-sheet))] text-body leading-none";

/** True on pointer devices only: a tap fires a mouse-like event with no leave. */
const canHover = (): boolean =>
  typeof window.matchMedia !== "function" || window.matchMedia("(hover: hover)").matches;

/** Whether the element shows a focus ring: focus from the keyboard rather than a click or tap. */
const isFocusVisible = (el: Element): boolean => {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
};

/**
 * The header's own icon: an emoji, the Computer mark or an image drawn larger with no tile around it; a space
 * with no icon keeps the tinted tile, since a lone letter needs a shape to read as an icon.
 */
function HeaderGlyph({ space }: { space: Space }) {
  const kind = glyphKind(space);
  if (kind === "letter") return <Glyph space={space} className={TILE} />;
  return (
    <span
      aria-hidden="true"
      data-space-icon-tile=""
      className={`mr-2 flex h-8 w-8 shrink-0 items-center justify-center leading-none ${
        kind === "image" ? "overflow-hidden rounded-sm" : "text-[26px]"
      }`}
    >
      <SpaceIconContent space={space} imageClass="size-full rounded-[inherit] object-cover" />
    </span>
  );
}

function Glyph({ space, className }: { space: Space; className: string }) {
  return (
    <span aria-hidden="true" data-space-icon-tile="" className={className}>
      <SpaceIconContent space={space} imageClass="size-full rounded-[inherit] object-contain" />
    </span>
  );
}

/**
 * Attention from OTHER spaces: one small dot beside the current space's name (red: a space needs you). Dots
 * rather than an edge strip, because a full-height line read as a divider. Takes no width while idle.
 */
function OtherSpaceDots({ needsYou }: { needsYou: boolean }) {
  return (
    <m.span
      aria-hidden="true"
      data-space-activity={needsYou ? "needs-you" : "idle"}
      initial={false}
      animate={{ opacity: needsYou ? 1 : 0 }}
      transition={springs.micro}
      className={`pointer-events-none flex shrink-0 items-center gap-1 ${needsYou ? "ml-2" : ""}`}
    >
      {needsYou ? <span data-space-alert="needs-you" className="h-2 w-2 rounded-full bg-warning" /> : null}
    </m.span>
  );
}

function SpaceStatusDot({ attention, running }: { attention: number; running: boolean }) {
  const label = attention > 0 ? "Waiting for input" : running ? "Job running" : undefined;
  return (
    <span
      className="flex h-4 w-4 shrink-0 items-center justify-center"
      data-space-job-status={label ? "on" : "idle"}
    >
      <span
        {...(label ? { role: "status", "aria-label": label } : {})}
        title={label}
        className={`h-2 w-2 rounded-full ${
          attention > 0
            ? "bg-warning ring-2 ring-warning/25"
            : running
              ? "bg-accent sidebar-working-dot"
              : "opacity-0"
        }`}
      />
    </span>
  );
}

interface DragState {
  dragId: string | null;
  overId: string | null;
  start: (id: string) => void;
  over: (id: string | null) => void;
  end: () => void;
  drop: (id: string | null, e: DragEvent<HTMLElement>) => void;
}

/** One space in the picker (v1's AgentRow): glyph, name, status dot, hover actions, context menu, drag handle. */
function PickerRow({
  space,
  selected,
  attention,
  running,
  dnd,
  canReorder,
  menu,
  editing,
  onRename,
  onEndRename,
  onOpen,
  onNewJob,
  onSettings,
  position,
  count,
  onMoveByOffset,
}: {
  space: Space;
  selected: boolean;
  attention: number;
  running: boolean;
  dnd: DragState;
  canReorder: boolean;
  menu: (space: Space) => ContextMenuNodes;
  editing: boolean;
  onRename: (name: string) => void;
  onEndRename: () => void;
  onOpen: () => void;
  onNewJob: () => void;
  onSettings: () => void;
  position: number;
  count: number;
  onMoveByOffset: (offset: -1 | 1) => void;
}) {
  const row = useRowMenu(`${space.name} actions`, () => menu(space), !editing);
  const [draft, setDraft] = useState(space.name);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!editing) return;
    setDraft(space.name);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing, space.name]);
  const commit = () => {
    onEndRename();
    const name = draft.trim();
    if (name && name !== space.name) onRename(name);
  };
  const dropHere = dnd.overId === space.id && dnd.dragId !== space.id;
  return (
    <li
      aria-label={`${space.name}, space ${position + 1} of ${count}`}
      data-space-drop-id={space.id}
      onDragOver={
        canReorder
          ? (e) => {
              if (!dnd.dragId) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              dnd.over(space.id);
            }
          : undefined
      }
      onDrop={
        canReorder
          ? (e) => {
              if (!dnd.dragId) return;
              e.preventDefault();
              dnd.drop(space.id, e);
            }
          : undefined
      }
      style={splashStyle(swatchFor(space.id))}
      className="relative rounded-sm"
    >
      {dropHere ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-1 top-0 z-10 h-0.5 rounded-full bg-primary"
        />
      ) : null}
      <div
        {...row.props}
        className={`sidebar-chat-row group relative flex h-8 shrink-0 items-center pl-3 transition-colors duration-100 ${
          selected
            ? "panel-row-active rounded-sm text-ink"
            : "rounded-sm text-ink-muted hover:bg-wash hover:text-ink"
        } ${dnd.dragId === space.id ? "opacity-45" : ""}`}
      >
        <button
          type="button"
          draggable={canReorder && !editing}
          disabled={!canReorder}
          aria-label={
            canReorder
              ? `Reorder ${space.name}. Position ${position + 1} of ${count}. Use arrow keys to move.`
              : `${space.name}. Clear the search to reorder spaces.`
          }
          title={canReorder ? "Drag to reorder. Arrow keys move it." : "Clear the search to reorder spaces"}
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", space.id);
            dnd.start(space.id);
          }}
          onDragEnd={dnd.end}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
              e.preventDefault();
              onMoveByOffset(-1);
            } else if (e.key === "ArrowDown" || e.key === "ArrowRight") {
              e.preventDefault();
              onMoveByOffset(1);
            }
          }}
          className={`relative flex h-full w-5 shrink-0 items-center justify-center pl-0.5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/50 ${
            canReorder ? "cursor-grab touch-none active:cursor-grabbing" : ""
          }`}
        >
          <Glyph
            space={space}
            className={`flex size-4.5 items-center justify-center rounded-xs bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-[12px] leading-none ${
              canReorder
                ? "transition-opacity duration-100 group-hover:opacity-0 group-has-[:focus-visible]:opacity-0"
                : ""
            }`}
          />
          {canReorder ? (
            <Bars3Icon
              aria-hidden="true"
              className="absolute size-3.5 text-ink-muted/70 opacity-0 transition-opacity duration-100 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100"
            />
          ) : null}
        </button>
        {editing ? (
          <input
            ref={inputRef}
            aria-label="Space name"
            className="h-full min-w-0 grow bg-transparent pl-1 pr-1 text-ui font-medium text-ink focus:outline-none"
            value={draft}
            maxLength={80}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
              if (e.key === "Escape") onEndRename();
            }}
          />
        ) : (
          <button
            type="button"
            onClick={onOpen}
            data-space-open-id={space.id}
            aria-current={selected ? "true" : undefined}
            title={`Open ${space.name}`}
            className="h-full min-w-0 grow truncate pl-1 pr-1 text-left text-ui font-medium text-ink"
          >
            {space.name}
          </button>
        )}
        {!editing ? (
          <>
            <button
              type="button"
              title={`New job in ${space.name}`}
              aria-label={`New job in ${space.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onNewJob();
              }}
              className="hidden shrink-0 items-center rounded-xs p-1 text-ink-muted transition-colors duration-100 hover:bg-ink/8 hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40 group-focus-within:inline-flex group-hover:inline-flex"
            >
              <PencilSquareIcon className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              title={`${space.name} settings`}
              aria-label={`${space.name} settings`}
              onClick={(e) => {
                e.stopPropagation();
                onSettings();
              }}
              className="mr-0.5 hidden shrink-0 items-center rounded-xs p-1 text-ink-muted transition-colors duration-100 hover:bg-ink/8 hover:text-ink focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40 group-focus-within:inline-flex group-hover:inline-flex"
            >
              <Cog6ToothIcon className="size-3.5" aria-hidden="true" />
            </button>
          </>
        ) : null}
        <button
          type="button"
          onClick={onOpen}
          title={`Open ${space.name}`}
          aria-label={`Open ${space.name}`}
          className="flex h-full w-6 shrink-0 items-center justify-center pr-0.5 text-ink-muted hover:text-ink"
        >
          {attention > 0 || running ? (
            <SpaceStatusDot attention={attention} running={running} />
          ) : (
            <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
          )}
        </button>
      </div>
      {row.menu}
    </li>
  );
}

/**
 * The panel's header and the space picker under it (v1's SpaceSelector). At rest it is a clean identity block on
 * the frame: the space's tile, its name in the display face, and a chevron. Hovering with a mouse previews the
 * list; a click, tap or Enter turns the name into a search box. Open, the block becomes the top of one card with
 * the list flush beneath, so a pointer can't fall through a gap and close it. Arrow keys walk the rows, Escape
 * clears the query and then closes.
 */
/**
 * The header actions' background: the panel's frame fading in over the end of the name, with the trigger's hover
 * wash on top while the trigger is hovered, so the two read as one surface.
 */
const HEADER_FADE =
  "linear-gradient(to right, transparent, var(--space-fade-wash, transparent) 28px), linear-gradient(to right, transparent, var(--color-sheet) 28px)";

export function SpaceSelector({
  space,
  spaces,
  markers,
  layout,
  onLayoutChange,
  canCreate,
  menu,
  renamingId,
  onRenamingChange,
  onRename,
  onNewSpace,
  onNewJobIn,
  badge,
  actions,
  actionsPinned = false,
  footer,
  organizationTo,
  onOrganizationOpen,
  children,
}: {
  space: Space;
  spaces: Space[];
  markers: RailMarkers;
  layout: RailLayout;
  onLayoutChange?: (next: RailLayout) => void;
  canCreate: boolean;
  menu: (space: Space) => ContextMenuNodes;
  renamingId: string | null;
  onRenamingChange: (id: string | null) => void;
  onRename: (space: Space, name: string) => void;
  onNewSpace: () => void;
  onNewJobIn: (space: Space) => void;
  /** A small mark right after the space's name (the sandbox's state), if any. */
  badge?: ReactNode;
  /**
   * Buttons laid over the right end of the name's row (the sandbox's), faded in on a background that runs into the
   * name while the header is hovered or holds focus, so the name keeps the whole row otherwise. Always shown on
   * touch, and while `actionsPinned`.
   */
  actions?: ReactNode;
  actionsPinned?: boolean;
  /** Below the name in the same card (the space's page toolbar). */
  footer?: ReactNode;
  /**
   * Where the organization's name leads (its settings), for someone who may see them; without it the name is plain
   * text. `onOrganizationOpen` runs as it is followed (the phone drawer closes).
   */
  organizationTo?: string | undefined;
  onOrganizationOpen?: (() => void) | undefined;
  /** Extra header content under the name, if any. */
  children?: ReactNode;
}) {
  const navigate = useNavigate();
  // The organization's name (on Personal, the instance's), quietly above the space's. Nothing until it is named.
  const methods = useSignInMethods().data;
  const organization = methods?.organization?.trim() || null;
  const logo = methods?.logoUrl ?? null;
  const [open, setOpen] = useState(false);
  // `open` shows the list (a hover preview included); `searching` is the narrower "the title is now a text input"
  // state: a hover preview must never take the name away, only a real activation does.
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // The list drops from just under the name row, over the toolbar, rather than from the foot of the header. It is
  // rendered inside the header, right after the name row, so it stacks above the toolbar it covers (the open header
  // is raised over the panel, sidebar.css) and comes straight after the name in the tab order.
  const header = useRef<HTMLDivElement>(null);
  const nameRow = useRef<HTMLDivElement>(null);
  const [listTop, setListTop] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const row = nameRow.current?.getBoundingClientRect();
      const box = header.current?.getBoundingClientRect();
      if (row && box) setListTop(row.bottom - box.top);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, searching]);
  const input = useRef<HTMLInputElement>(null);
  const bodyId = useId();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  const needsYou = spaces.some((s) => s.id !== space.id && markerFor(s, markers).attention > 0);

  const arranged = arrange(spaces, layout);
  const ordered = [...arranged.rail, ...arranged.more];
  const superSpace = spaces.find((s) => s.kind === "super");
  const rows = (superSpace ? [...ordered, superSpace] : ordered).filter((s) =>
    s.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const canReorder = Boolean(onLayoutChange) && query.trim() === "";

  const pendingFocus = useRef<"input" | "trigger" | null>(null);
  // Set while focus is handed back to the trigger after the picker closes, so that focus doesn't preview it again.
  const restoringFocus = useRef(false);
  useLayoutEffect(() => {
    if (searching && pendingFocus.current === "input") {
      pendingFocus.current = null;
      input.current?.focus();
    } else if (!searching && pendingFocus.current === "trigger") {
      pendingFocus.current = null;
      restoringFocus.current = true;
      trigger.current?.focus();
      restoringFocus.current = false;
    }
  }, [searching]);

  const moveRowFocus = (direction: 1 | -1) => {
    const body = document.getElementById(bodyId);
    const els = body ? Array.from(body.querySelectorAll<HTMLElement>("[data-space-open-id]")) : [];
    if (!els.length) return;
    const at = els.indexOf(document.activeElement as HTMLElement);
    const next =
      at === -1
        ? direction === 1
          ? 0
          : els.length - 1
        : Math.min(els.length - 1, Math.max(0, at + direction));
    els[next]?.focus();
  };

  useEffect(() => setOpen(false), [space.id]);
  useEffect(() => {
    if (!open) {
      setSearching(false);
      setQuery("");
    }
  }, [open]);

  // WebKit does not focus a button on tap, so tapping a row blurs the search input with no related target
  // before the click lands; closing on that blur would unmount the row under the finger. Only a blur from a
  // gesture that started outside means focus left the picker.
  const pointerInside = useRef(false);
  useEffect(() => {
    if (!open) return;
    pointerInside.current = false;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as HTMLElement;
      // Row context menus are portalled; let their actions finish normally.
      const inside = Boolean(root.current?.contains(target)) || Boolean(target.closest('[role="menu"]'));
      pointerInside.current = inside;
      if (!inside) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [open]);

  const applyMove = useCallback(
    (id: string, targetId: string | null) => {
      const next = moveSpace(
        arranged,
        id,
        arranged.more.some((s) => s.id === id) ? "more" : "rail",
        targetId,
      );
      if (next !== arranged) onLayoutChange?.(toLayout(next));
    },
    [arranged, onLayoutChange],
  );
  const dnd: DragState = {
    dragId,
    overId,
    start: setDragId,
    over: setOverId,
    end: () => {
      setDragId(null);
      setOverId(null);
    },
    drop: (id, e) => {
      const moving = dragId ?? e.dataTransfer.getData("text/plain");
      setDragId(null);
      setOverId(null);
      if (moving) applyMove(moving, id);
    },
  };

  const label = space.name;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the wrapper only tracks hover and focus leaving the picker
    <div
      ref={root}
      data-space-selector=""
      data-open={open ? "" : undefined}
      className="relative shrink-0"
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse" && !root.current?.contains(document.activeElement)) setOpen(false);
      }}
      onBlur={(event) => {
        if (event.relatedTarget === null && pointerInside.current) return;
        const next = event.relatedTarget;
        if (
          !event.currentTarget.contains(next as Node | null) &&
          !(next instanceof Element && next.closest('[role="menu"]'))
        )
          setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          // Escape backs out one step at a time: a typed query clears first, then the picker closes.
          if (query) {
            setQuery("");
            return;
          }
          pendingFocus.current = "trigger";
          setOpen(false);
          return;
        }
        if (searching && event.key === "ArrowDown") {
          event.preventDefault();
          moveRowFocus(1);
        } else if (searching && event.key === "ArrowUp") {
          event.preventDefault();
          moveRowFocus(-1);
        }
      }}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("[data-space-open-id], [data-space-picker-close]")) {
          pendingFocus.current = "trigger";
          setOpen(false);
        }
      }}
    >
      <div
        ref={header}
        data-space-header=""
        style={splashStyle(swatchFor(space.id))}
        className="relative w-full min-w-0"
      >
        {/* The organization on its own row, its logo starting where the space's tile does below it: the card's
            1px outline and 4px padding plus the name row's 12px. */}
        {organization || logo ? (
          organizationTo ? (
            // As a link the row keeps its place: the hover wash's 4px inset is taken from the row's padding.
            <p
              data-space-organization=""
              className="flex min-w-0 pt-1 pr-1 pb-0.5 pl-[13px] text-micro font-normal leading-tight text-ink-subtle"
            >
              <Link
                to={organizationTo}
                onClick={onOrganizationOpen}
                data-space-organization-link=""
                aria-label={`${organization ?? "Organization"} settings`}
                title={organization ? `${organization} settings` : "Organization settings"}
                className="flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md p-1 transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/40"
              >
                <OrgLogo url={logo} size={14} />
                {organization ? <span className="truncate">{organization}</span> : null}
              </Link>
            </p>
          ) : (
            <p
              data-space-organization=""
              className="flex min-w-0 items-center gap-1.5 pt-2 pr-2 pb-1.5 pl-[17px] text-micro font-normal leading-tight text-ink-subtle"
              title={organization ?? undefined}
            >
              <OrgLogo url={logo} size={14} />
              {organization ? <span className="truncate">{organization}</span> : null}
            </p>
          )
        ) : null}
        {/* The name row, who is here and the page toolbar: a card of their own, layered in the header's (sidebar.css). */}
        <div data-space-card="" className="mb-2 rounded-[14px] border border-line bg-sheet p-1">
          {searching ? (
            <div ref={nameRow} className="flex h-10 w-full min-w-0 items-center pl-3 text-ink coarse:h-12">
              <HeaderGlyph space={space} />
              <span className="flex h-full min-w-0 grow items-center pr-3">
                <input
                  ref={input}
                  type="search"
                  data-space-search-input=""
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      const first = document
                        .getElementById(bodyId)
                        ?.querySelector<HTMLElement>("[data-space-open-id]");
                      if (first) {
                        event.preventDefault();
                        first.click();
                      }
                    }
                  }}
                  aria-label={`Search spaces, current space: ${label}`}
                  aria-controls={bodyId}
                  placeholder="Search spaces…"
                  autoComplete="off"
                  spellCheck={false}
                  className="min-w-0 grow truncate bg-transparent font-display text-h3 font-semibold text-ink placeholder:font-normal placeholder:text-ink-muted focus:outline-none"
                />
                <OtherSpaceDots needsYou={needsYou} />
              </span>
            </div>
          ) : (
            <div
              ref={nameRow}
              className="group/space-header relative flex h-10 w-full min-w-0 items-stretch text-ink coarse:h-12"
              // Hovering the name previews the picker; the toolbar below it in the same card doesn't.
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse" && canHover()) setOpen(true);
              }}
            >
              <button
                ref={trigger}
                type="button"
                aria-label={`Switch space, current space: ${label}`}
                aria-expanded={open}
                aria-controls={bodyId}
                title={needsYou ? `${label}: another space needs you` : `Switch space: ${label}`}
                // Keyboard focus previews the picker as mouse hover does, so its New space is reachable without
                // hover. A mouse click or a tap focuses without :focus-visible and leaves it to the click.
                onFocus={(event) => {
                  if (!restoringFocus.current && isFocusVisible(event.currentTarget)) setOpen(true);
                }}
                onClick={() => {
                  // Mouse hover or keyboard focus may already show the preview; a tap opens it. Either way an
                  // explicit activation (never the passive preview) turns the title into the search box.
                  setOpen(true);
                  pendingFocus.current = "input";
                  setSearching(true);
                }}
                className="peer flex h-full min-w-0 grow items-center rounded-md pl-3 text-left transition-colors duration-100 hover:bg-wash focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/40"
              >
                <HeaderGlyph space={space} />
                <span className="flex h-full min-w-0 grow items-center">
                  <span className="flex min-w-0 grow flex-col justify-center">
                    <span className="flex min-w-0 items-center gap-1">
                      <span
                        data-space-current-name=""
                        className="truncate font-display text-h3 font-semibold"
                        title={label}
                      >
                        {label}
                      </span>
                      {badge}
                    </span>
                  </span>
                  <OtherSpaceDots needsYou={needsYou} />
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center text-ink-muted coarse:h-11 coarse:w-11">
                    <ChevronUpDownIcon aria-hidden="true" className="size-4" />
                  </span>
                </span>
              </button>
              {actions ? (
                <div
                  data-space-header-actions=""
                  className={`absolute inset-y-0 right-0 flex items-center rounded-r-md pr-1.5 pl-8 transition-opacity duration-150 peer-hover:[--space-fade-wash:var(--color-wash)] motion-reduce:transition-none ${
                    actionsPinned
                      ? "opacity-100"
                      : "pointer-events-none opacity-0 group-focus-within/space-header:pointer-events-auto group-focus-within/space-header:opacity-100 group-hover/space-header:pointer-events-auto group-hover/space-header:opacity-100 coarse:pointer-events-auto coarse:opacity-100"
                  }`}
                  style={{ background: HEADER_FADE }}
                >
                  {actions}
                </div>
              ) : null}
            </div>
          )}
          {/* Rows stay mounted so their menus and edits survive dismissal. */}
          <m.div
            id={bodyId}
            initial={false}
            animate={{ opacity: open ? 1 : 0 }}
            transition={springs.micro}
            data-surface="menu"
            style={listTop === undefined ? undefined : { top: listTop }}
            className={`space-picker-body absolute inset-x-0 z-30 max-h-[calc(100dvh-128px)] overflow-y-auto bg-sheet p-1.5 pt-1 ${
              listTop === undefined ? "top-full" : ""
            } ${open ? "" : "hidden"}`}
          >
            <div className="flex h-10 items-center justify-between pl-3 pr-1">
              <span className="text-micro font-semibold text-ink-subtle">Spaces</span>
              <span className="flex items-center [&_svg]:size-4">
                <button
                  type="button"
                  title={`${space.name} settings`}
                  aria-label={`${space.name} settings`}
                  data-space-picker-close=""
                  onClick={() => navigate(spacePath(space.id, "settings"))}
                  className="rounded-sm p-1 text-ink-muted transition-[color,background-color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40"
                >
                  <Cog6ToothIcon aria-hidden="true" />
                </button>
              </span>
            </div>
            <ul
              aria-label="Spaces"
              className="sidebar-chat-list flex shrink-0 flex-col overflow-y-auto overscroll-contain"
              style={{ maxHeight: 6.5 * 32 }}
            >
              {query.trim() && rows.length === 0 ? (
                <p role="status" className="px-3 py-2 text-micro text-ink-subtle">
                  No spaces match &ldquo;{query.trim()}&rdquo;.
                </p>
              ) : null}
              {rows.map((s, index) => {
                const marker = markerFor(s, markers);
                return (
                  <PickerRow
                    key={s.id}
                    space={s}
                    selected={s.id === space.id}
                    attention={marker.attention}
                    running={marker.running}
                    dnd={dnd}
                    canReorder={canReorder && s.kind !== "super"}
                    menu={menu}
                    editing={renamingId === s.id}
                    onRename={(name) => onRename(s, name)}
                    onEndRename={() => onRenamingChange(null)}
                    onOpen={() => navigate(spaceOpenPath(s.id))}
                    onNewJob={() => onNewJobIn(s)}
                    onSettings={() => navigate(spacePath(s.id, "settings"))}
                    position={index}
                    count={rows.length}
                    onMoveByOffset={(offset) => {
                      const at = ordered.findIndex((x) => x.id === s.id);
                      const target = ordered[at + (offset === 1 ? 2 : -1)];
                      applyMove(s.id, target?.id ?? null);
                    }}
                  />
                );
              })}
            </ul>
            {/* New space as the list's last row (ticket #161), a full row to tap on a phone. */}
            {canCreate ? (
              <div className="mt-1 border-t border-line pt-1">
                <button
                  type="button"
                  data-space-picker-close=""
                  data-space-picker-new=""
                  onClick={onNewSpace}
                  className="flex h-10 w-full items-center gap-2 rounded-sm pl-3 text-left text-ui font-medium text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/40 coarse:h-12"
                >
                  <PlusIcon aria-hidden="true" className="size-4 shrink-0" />
                  New space
                </button>
              </div>
            ) : null}
          </m.div>
          {/* Covered by the list while it is open: a keyboard step into them closes the picker so they show. */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: the wrapper only notices focus arriving in its controls */}
          <div className="contents" onFocus={() => setOpen(false)}>
            {children}
            {footer}
          </div>
        </div>
      </div>
      <span role="status" className="sr-only">
        {needsYou ? "Another space needs your input" : ""}
      </span>
    </div>
  );
}
