/**
 * The context menu, one owner for every right-click / long-press menu.
 *
 * Call sites describe WHAT the menu offers (a node list); this owns HOW a menu
 * behaves: measured viewport-safe placement with flipping, a scrollable action
 * region when the list is taller than the space it has, nested submenus that
 * survive the diagonal pointer travel into them, roving keyboard focus, and the
 * touch-hold gating a long-press needs (the finger is still down when the menu
 * appears, so the row under it must not fire).
 *
 * A menu built by hand at each call site drifts: three near-identical panels is
 * how the overflow bug reached shipping, each guessed its own height, and the
 * guess stopped being true as soon as an action was added.
 */
import { CheckIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import type React from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  firstEnabledIndex,
  lastEnabledIndex,
  MENU_PANEL_ATTR,
  type MenuPlacement,
  type MenuRect,
  type MenuSize,
  menuPanelStyle,
  nextEnabledIndex,
  placeMenu,
  placeSubmenu,
  SUBMENU_CLOSE_DELAY_MS,
  SUBMENU_OPEN_DELAY_MS,
} from "./geometry";
import { SidebarMenuActionGate } from "./gesture";

type MenuIcon = React.ComponentType<{ className?: string }>;
export type ContextMenuTone = "default" | "muted" | "danger";

export type ContextMenuNode =
  | { kind: "separator" }
  | {
      kind: "action";
      id: string;
      label: React.ReactNode;
      icon?: MenuIcon;
      tone?: ContextMenuTone;
      disabled?: boolean;
      /** Hover/accessible explanation, a disabled row must always carry one. */
      title?: string;
      /** Present (true or false) renders a selection row rather than a command. */
      checked?: boolean;
      onSelect: () => void;
    }
  | {
      kind: "submenu";
      id: string;
      label: string;
      icon?: MenuIcon;
      tone?: ContextMenuTone;
      disabled?: boolean;
      items: ContextMenuNodes;
    };

/** Conditional rows read better as `cond && node` than as array surgery. */
export type ContextMenuNodes = ReadonlyArray<ContextMenuNode | false | null | undefined>;

export type ContextMenuAnchor = { x: number; y: number };

const presentNodes = (nodes: ContextMenuNodes): ContextMenuNode[] =>
  nodes.filter(Boolean) as ContextMenuNode[];

// z-[110] sits above the mobile nav drawer (z-50) and its scrim (z-40) so
// portaled menus aren't trapped behind the overlay on touch layouts.
/**
 * Daylight menu (design.md § Components, "Popovers, menus, dialogs"): the
 * sheet, `r-md`, the one floating hairline (`shadow-float`), 6px of inner
 * padding, and 36px rows with the wash hover and `r-sm` corners.
 */
const panelClass = "z-[110] w-52 p-1.5 rounded-md bg-sheet shadow-float";

const rowBase =
  "w-full flex items-center gap-2 rounded-sm px-3 h-9 text-left text-ui outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40";

const toneClass: Record<ContextMenuTone, string> = {
  default: "text-ink",
  muted: "text-ink-muted hover:text-ink focus:text-ink",
  danger: "text-error-ink",
};

const rowClass = (tone: ContextMenuTone, disabled: boolean): string =>
  [rowBase, toneClass[tone], disabled ? "opacity-50 cursor-not-allowed" : "hover:bg-wash focus:bg-wash"].join(
    " ",
  );

const viewportSize = () => ({
  width: typeof window === "undefined" ? 1024 : window.innerWidth,
  height: typeof window === "undefined" ? 768 : window.innerHeight,
});

const rectOf = (el: Element | null): MenuRect | null => {
  if (!el) return null;
  const { top, right, bottom, left } = el.getBoundingClientRect();
  return { top, right, bottom, left };
};

const samePlacement = (a: MenuPlacement | null, b: MenuPlacement): boolean =>
  a != null && a.top === b.top && a.left === b.left && a.maxHeight === b.maxHeight;

type PlaceFn = (size: MenuSize) => MenuPlacement;

export type RunMenuAction = (action: () => void) => void;

/**
 * A touch-opened menu appears under a finger that is still down. Keep it inert
 * until the finger lifts, then let exactly one action through per open, a
 * touchend and its synthetic click must not run the same action twice.
 */
const useMenuInteraction = ({
  deferInteraction,
  onClose,
}: {
  deferInteraction: boolean;
  onClose: () => void;
}): { interactive: boolean; runAction: RunMenuAction } => {
  const [interactive, setInteractive] = useState(!deferInteraction);
  const gateRef = useRef<SidebarMenuActionGate | null>(null);
  if (!gateRef.current) {
    gateRef.current = new SidebarMenuActionGate(!deferInteraction);
  }

  useEffect(() => {
    const gate = gateRef.current;
    if (!gate) return;
    if (!deferInteraction) {
      gate.setInteractive(true);
      setInteractive(true);
      return;
    }

    gate.setInteractive(false);
    setInteractive(false);
    let queued = false;
    let enableTimer: number | null = null;
    const enable = () => {
      if (queued) return;
      queued = true;
      // Keep the gate closed through the release event's synthetic click.
      enableTimer = window.setTimeout(() => {
        gate.setInteractive(true);
        setInteractive(true);
      }, 0);
    };
    document.addEventListener("touchend", enable, { passive: true });
    document.addEventListener("pointerup", enable);
    const fallback = window.setTimeout(enable, 700);
    return () => {
      document.removeEventListener("touchend", enable);
      document.removeEventListener("pointerup", enable);
      window.clearTimeout(fallback);
      if (enableTimer != null) window.clearTimeout(enableTimer);
    };
  }, [deferInteraction]);

  const runAction = useCallback<RunMenuAction>(
    (action) => {
      gateRef.current?.run(() => {
        onClose();
        action();
      });
    },
    [onClose],
  );

  return { interactive, runAction };
};

const useDismissOnOutside = (onClose: () => void) => {
  useEffect(() => {
    // The opening pointerdown happened before the menu mounted. Listening only
    // for the next pointerdown means release cannot dismiss the menu, while an
    // immediate intentional outside tap still can (no time-based grace gap).
    // A submenu is its own portal, so "inside" means any panel of this menu.
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.(`[${MENU_PANEL_ATTR}]`)) return;
      onClose();
    };
    // Panels stop Escape themselves (a submenu closes first); this is the
    // backstop for a menu that never took focus, like a touch-hold open.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);
};

/** Give the keyboard back what it had before the menu took focus. */
const useRestoreFocus = (enabled: boolean) => {
  useEffect(() => {
    if (!enabled) return;
    const previous = document.activeElement as HTMLElement | null;
    return () => {
      if (previous?.isConnected) previous.focus?.();
    };
  }, [enabled]);
};

type OpenSubmenu = {
  id: string;
  menuRect: MenuRect;
  itemRect: MenuRect;
  fromKeyboard: boolean;
};

const MenuPanel: React.FC<{
  nodes: ContextMenuNodes;
  place: PlaceFn;
  label: string;
  interactive: boolean;
  runAction: RunMenuAction;
  closeAll: () => void;
  /** Submenus only: close this level and hand focus back to the trigger. */
  onDismissSelf?: () => void;
  /** Root: take focus so the keyboard can walk the menu. */
  autoFocusPanel?: boolean;
  /** Submenu opened from a trigger: land on its first action. */
  autoFocusFirstItem?: boolean;
  onPointerEnterPanel?: () => void;
  onPointerLeavePanel?: () => void;
}> = ({
  nodes,
  place,
  label,
  interactive,
  runAction,
  closeAll,
  onDismissSelf,
  autoFocusPanel = false,
  autoFocusFirstItem = false,
  onPointerEnterPanel,
  onPointerLeavePanel,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [openSubmenu, setOpenSubmenu] = useState<OpenSubmenu | null>(null);
  const submenuTimer = useRef<number | null>(null);

  const items = useMemo(() => presentNodes(nodes), [nodes]);
  /** Focusable rows only, separators are skipped. */
  const focusable = useMemo(
    () =>
      items.flatMap((node, index) =>
        node.kind === "action" || node.kind === "submenu" ? [{ node, index }] : [],
      ),
    [items],
  );
  const navItems = useMemo(
    () => focusable.map((entry) => ({ disabled: Boolean(entry.node.disabled) })),
    [focusable],
  );

  // Measure before paint so the menu never flashes at an unclamped position.
  // scrollHeight is the FULL content height even once maxHeight clips it, so
  // the placement it feeds stays stable instead of oscillating.
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const measure = () => {
      const next = place({ width: el.offsetWidth, height: el.scrollHeight });
      setPlacement((prev) => (samePlacement(prev, next) ? prev : next));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [place, items.length]);

  useEffect(() => {
    if (autoFocusPanel) panelRef.current?.focus({ preventScroll: true });
  }, [autoFocusPanel]);

  // Once per open: landing on the first action is the keyboard contract, but
  // re-running it on any parent re-render would yank focus off whatever row the
  // arrow keys had reached.
  const landedRef = useRef(false);
  useEffect(() => {
    if (!autoFocusFirstItem || landedRef.current) return;
    landedRef.current = true;
    setActiveIndex(firstEnabledIndex(navItems));
  }, [autoFocusFirstItem, navItems]);

  useEffect(() => {
    if (activeIndex < 0) return;
    const el = itemRefs.current[activeIndex];
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const clearSubmenuTimer = useCallback(() => {
    if (submenuTimer.current != null) {
      window.clearTimeout(submenuTimer.current);
      submenuTimer.current = null;
    }
  }, []);

  useEffect(() => clearSubmenuTimer, [clearSubmenuTimer]);

  const openSubmenuAt = useCallback(
    (focusIndex: number, fromKeyboard: boolean) => {
      const entry = focusable[focusIndex];
      if (entry?.node.kind !== "submenu" || entry.node.disabled) return;
      const menuRect = rectOf(panelRef.current);
      const itemRect = rectOf(itemRefs.current[focusIndex] ?? null);
      if (!menuRect || !itemRect) return;
      clearSubmenuTimer();
      setActiveIndex(focusIndex);
      setOpenSubmenu({ id: entry.node.id, menuRect, itemRect, fromKeyboard });
    },
    [focusable, clearSubmenuTimer],
  );

  const closeSubmenu = useCallback(
    (refocus: boolean) => {
      clearSubmenuTimer();
      setOpenSubmenu(null);
      if (refocus) itemRefs.current[activeIndex]?.focus({ preventScroll: true });
    },
    [activeIndex, clearSubmenuTimer],
  );

  const scheduleSubmenuClose = useCallback(() => {
    clearSubmenuTimer();
    submenuTimer.current = window.setTimeout(() => {
      submenuTimer.current = null;
      setOpenSubmenu(null);
    }, SUBMENU_CLOSE_DELAY_MS);
  }, [clearSubmenuTimer]);

  const onRowPointerEnter = useCallback(
    (focusIndex: number) => {
      const entry = focusable[focusIndex];
      if (!entry) return;
      if (entry.node.kind === "submenu" && !entry.node.disabled) {
        clearSubmenuTimer();
        if (openSubmenu?.id === entry.node.id) return;
        submenuTimer.current = window.setTimeout(() => {
          submenuTimer.current = null;
          openSubmenuAt(focusIndex, false);
        }, SUBMENU_OPEN_DELAY_MS);
        return;
      }
      // Hovering a sibling closes an open submenu, but only after the travel
      // delay, a pointer aiming diagonally at the submenu crosses siblings.
      if (openSubmenu) scheduleSubmenuClose();
    },
    [focusable, openSubmenu, clearSubmenuTimer, openSubmenuAt, scheduleSubmenuClose],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      const settle = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      switch (e.key) {
        case "ArrowDown":
          settle();
          return setActiveIndex((current) => nextEnabledIndex(navItems, current, 1));
        case "ArrowUp":
          settle();
          return setActiveIndex((current) =>
            current < 0 ? lastEnabledIndex(navItems) : nextEnabledIndex(navItems, current, -1),
          );
        case "Home":
          settle();
          return setActiveIndex(firstEnabledIndex(navItems));
        case "End":
          settle();
          return setActiveIndex(lastEnabledIndex(navItems));
        case "ArrowRight":
          if (focusable[activeIndex]?.node.kind === "submenu") {
            settle();
            openSubmenuAt(activeIndex, true);
          }
          return;
        case "ArrowLeft":
          if (openSubmenu) {
            settle();
            return closeSubmenu(true);
          }
          if (onDismissSelf) {
            settle();
            onDismissSelf();
          }
          return;
        case "Escape":
          settle();
          if (openSubmenu) return closeSubmenu(true);
          return onDismissSelf ? onDismissSelf() : closeAll();
        case "Tab":
          settle();
          return closeAll();
        default:
          return;
      }
    },
    [navItems, activeIndex, focusable, openSubmenu, openSubmenuAt, closeSubmenu, onDismissSelf, closeAll],
  );

  // Rows move under an open submenu when the list scrolls; its anchor would lie.
  const onScroll = useCallback(() => {
    if (openSubmenu) closeSubmenu(false);
  }, [openSubmenu, closeSubmenu]);

  const submenuNode = openSubmenu
    ? focusable.find((entry) => entry.node.id === openSubmenu.id)?.node
    : undefined;

  const placeOpenSubmenu = useCallback<PlaceFn>(
    (size) =>
      placeSubmenu({
        menuRect: openSubmenu?.menuRect ?? { top: 0, right: 0, bottom: 0, left: 0 },
        itemRect: openSubmenu?.itemRect ?? { top: 0, right: 0, bottom: 0, left: 0 },
        size,
        viewport: viewportSize(),
      }),
    [openSubmenu],
  );

  const renderRow = (node: ContextMenuNode, index: number) => {
    if (node.kind === "separator") {
      return <div key={`sep-${index}`} className="h-px bg-line mx-2 my-1" />;
    }
    const focusIndex = focusable.findIndex((entry) => entry.index === index);
    const disabled = Boolean(node.disabled);
    const selectable = node.kind === "action" && node.checked != null;
    const isSubmenu = node.kind === "submenu";
    const expanded = isSubmenu && openSubmenu?.id === node.id;
    const Icon = node.icon;

    return (
      // biome-ignore lint/a11y/useAriaPropsSupportedByRole: aria-checked belongs to menuitemradio, which is set on selectable rows only
      <button
        key={node.id}
        ref={(el) => {
          itemRefs.current[focusIndex] = el;
        }}
        type="button"
        role={selectable ? "menuitemradio" : "menuitem"}
        aria-checked={selectable ? Boolean(node.checked) : undefined}
        aria-haspopup={isSubmenu ? "menu" : undefined}
        aria-expanded={isSubmenu ? expanded : undefined}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        title={node.kind === "action" ? node.title : undefined}
        tabIndex={focusIndex === activeIndex ? 0 : -1}
        className={rowClass(node.tone ?? "default", disabled)}
        onPointerEnter={() => onRowPointerEnter(focusIndex)}
        onFocus={() => setActiveIndex(focusIndex)}
        onClick={() => {
          if (disabled) return;
          if (isSubmenu) {
            return expanded ? closeSubmenu(true) : openSubmenuAt(focusIndex, true);
          }
          runAction(node.onSelect);
        }}
      >
        {Icon && <Icon className="w-3.5 h-3.5 shrink-0" />}
        <span className="min-w-0 truncate">{node.label}</span>
        {isSubmenu && <ChevronRightIcon className="w-3.5 h-3.5 ml-auto shrink-0 text-ink-muted" />}
        {selectable && node.kind === "action" && node.checked && (
          <CheckIcon className="w-3.5 h-3.5 ml-auto shrink-0 text-splash-ink" />
        )}
      </button>
    );
  };

  return (
    <>
      {createPortal(
        <div
          ref={panelRef}
          {...{ [MENU_PANEL_ATTR]: "" }}
          role="menu"
          aria-label={label}
          aria-orientation="vertical"
          tabIndex={-1}
          style={{
            ...menuPanelStyle(placement ?? { top: 0, left: 0, maxHeight: 0 }),
            visibility: placement ? "visible" : "hidden",
            pointerEvents: interactive ? "auto" : "none",
          }}
          className={panelClass}
          onKeyDown={onKeyDown}
          onScroll={onScroll}
          onPointerEnter={onPointerEnterPanel}
          onPointerLeave={() => {
            onPointerLeavePanel?.();
            if (openSubmenu) scheduleSubmenuClose();
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {items.map(renderRow)}
        </div>,
        document.body,
      )}
      {openSubmenu && submenuNode?.kind === "submenu" && (
        <MenuPanel
          key={openSubmenu.id}
          nodes={submenuNode.items}
          label={submenuNode.label}
          place={placeOpenSubmenu}
          interactive={interactive}
          runAction={runAction}
          closeAll={closeAll}
          onDismissSelf={() => closeSubmenu(true)}
          autoFocusFirstItem={openSubmenu.fromKeyboard}
          onPointerEnterPanel={clearSubmenuTimer}
          onPointerLeavePanel={scheduleSubmenuClose}
        />
      )}
    </>
  );
};

/**
 * Right-click / long-press menu anchored at a pointer position.
 *
 * `deferInteraction` marks a touch-hold open: the menu renders inert until the
 * finger lifts and takes no focus, so the composer keyboard stays put.
 */
export const ContextMenu: React.FC<{
  anchor: ContextMenuAnchor;
  items: ContextMenuNodes;
  label: string;
  onClose: () => void;
  deferInteraction?: boolean;
}> = ({ anchor, items, label, onClose, deferInteraction = false }) => {
  const { interactive, runAction } = useMenuInteraction({
    deferInteraction,
    onClose,
  });
  useDismissOnOutside(onClose);
  useRestoreFocus(!deferInteraction);

  const place = useCallback<PlaceFn>(
    (size) => placeMenu({ x: anchor.x, y: anchor.y, size, viewport: viewportSize() }),
    [anchor.x, anchor.y],
  );

  return (
    <MenuPanel
      nodes={items}
      place={place}
      label={label}
      interactive={interactive}
      runAction={runAction}
      closeAll={onClose}
      autoFocusPanel={!deferInteraction}
    />
  );
};
