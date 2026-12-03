/**
 * Where a context menu sits, how tall it may be, and how the keyboard walks it.
 *
 * ONE owner for every context-menu surface, chat rows, folders, processes and
 * their submenus, on pointer and on touch alike. Placement is computed from the
 * panel's MEASURED size rather than a per-call-site guess: a hardcoded estimate
 * ("the chat menu is 352px tall") silently stops being true the moment an action
 * or a folder is added, and the overflow it causes is invisible until a user
 * right-clicks near the bottom of the screen and loses the actions below it.
 */

/** Breathing room between a menu and the viewport edge. */
export const MENU_VIEWPORT_PADDING = 8;

/** Never collapse a menu to an unusable sliver, one row's worth stays visible. */
export const MENU_MIN_HEIGHT = 44;

/** A submenu overlaps its parent so the pointer never crosses a dead gap. */
export const SUBMENU_OVERLAP = 4;

/** The panel's own vertical padding, so a submenu's first row lines up with its trigger. */
export const MENU_EDGE_INSET = 4;

/** Hover intent: a pointer passing over a submenu trigger shouldn't open it. */
export const SUBMENU_OPEN_DELAY_MS = 90;

/**
 * Forgiveness for the diagonal travel into an open submenu, the pointer leaves
 * the trigger row before it reaches the submenu, and must not close it en route.
 */
export const SUBMENU_CLOSE_DELAY_MS = 240;

/** Marks every menu panel so outside-dismissal can tell a submenu from the page. */
export const MENU_PANEL_ATTR = "data-context-menu-panel";

export type MenuViewport = { width: number; height: number };
export type MenuSize = { width: number; height: number };
export type MenuRect = { top: number; right: number; bottom: number; left: number };
export type MenuPlacement = { top: number; left: number; maxHeight: number };

const clamp = (value: number, low: number, high: number): number =>
  Math.min(Math.max(value, low), Math.max(low, high));

/**
 * Prefer `preferred`; flip to `flipped` when the menu would run off the right
 * edge; fall back to the last on-screen position when neither side fits.
 */
const horizontalFit = ({
  preferred,
  flipped,
  width,
  viewport,
  padding,
}: {
  preferred: number;
  flipped: number;
  width: number;
  viewport: MenuViewport;
  padding: number;
}): number => {
  const rightmost = viewport.width - padding - width;
  if (preferred >= padding && preferred <= rightmost) return preferred;
  if (flipped >= padding && flipped <= rightmost) return flipped;
  return clamp(preferred, padding, rightmost);
};

/**
 * Prefer opening downward from `preferred`; flip to end at `flipEdge` when the
 * full height fits above but not below. When neither side fits, take the taller
 * side and let the caller scroll, an action out of reach is worse than a scroll.
 */
const verticalFit = ({
  preferred,
  flipEdge,
  height,
  viewport,
  padding,
}: {
  preferred: number;
  flipEdge: number;
  height: number;
  viewport: MenuViewport;
  padding: number;
}): number => {
  const spaceBelow = viewport.height - padding - preferred;
  const spaceAbove = flipEdge - padding;
  const lowest = Math.max(padding, viewport.height - padding - MENU_MIN_HEIGHT);

  if (height <= spaceBelow) return clamp(preferred, padding, lowest);
  if (height <= spaceAbove) return clamp(flipEdge - height, padding, lowest);
  return spaceBelow >= spaceAbove ? clamp(preferred, padding, lowest) : padding;
};

const placementFrom = (
  top: number,
  left: number,
  viewport: MenuViewport,
  padding: number,
): MenuPlacement => ({
  top,
  left,
  maxHeight: Math.max(MENU_MIN_HEIGHT, viewport.height - padding - top),
});

/** Place a root menu at the pointer, flipping and capping to stay on screen. */
export const placeMenu = ({
  x,
  y,
  size,
  viewport,
  padding = MENU_VIEWPORT_PADDING,
}: {
  x: number;
  y: number;
  size: MenuSize;
  viewport: MenuViewport;
  padding?: number;
}): MenuPlacement => {
  const left = horizontalFit({
    preferred: x,
    flipped: x - size.width,
    width: size.width,
    viewport,
    padding,
  });
  const top = verticalFit({
    preferred: y,
    flipEdge: y,
    height: size.height,
    viewport,
    padding,
  });
  return placementFrom(top, left, viewport, padding);
};

/**
 * Place a submenu beside its trigger row: to the right of the parent panel when
 * there is room, mirrored to its left when there isn't.
 */
export const placeSubmenu = ({
  menuRect,
  itemRect,
  size,
  viewport,
  padding = MENU_VIEWPORT_PADDING,
}: {
  menuRect: MenuRect;
  itemRect: MenuRect;
  size: MenuSize;
  viewport: MenuViewport;
  padding?: number;
}): MenuPlacement => {
  const left = horizontalFit({
    preferred: menuRect.right - SUBMENU_OVERLAP,
    flipped: menuRect.left - size.width + SUBMENU_OVERLAP,
    width: size.width,
    viewport,
    padding,
  });
  const top = verticalFit({
    preferred: itemRect.top - MENU_EDGE_INSET,
    flipEdge: itemRect.bottom + MENU_EDGE_INSET,
    height: size.height,
    viewport,
    padding,
  });
  return placementFrom(top, left, viewport, padding);
};

/**
 * CSS backstop for the measured placement. The dynamic viewport units re-clamp
 * after rotation, browser-chrome changes, or a safe-area change without waiting
 * for a React render, which is what keeps a touch-opened menu reachable.
 */
export const menuPanelStyle = ({ top, left, maxHeight }: MenuPlacement) => {
  const topInset = "calc(var(--turnpanel-safe-top, env(safe-area-inset-top, 0px)) + 8px)";
  const bottomInset = "calc(env(safe-area-inset-bottom, 0px) + 8px)";
  const topExpr = `clamp(${topInset}, ${Math.max(0, top)}px, calc(100dvh - ${bottomInset} - ${MENU_MIN_HEIGHT}px))`;

  return {
    position: "fixed" as const,
    top: topExpr,
    left: `${Math.max(0, left)}px`,
    maxHeight: `min(${Math.max(MENU_MIN_HEIGHT, maxHeight)}px, calc(100dvh - ${topExpr} - ${bottomInset}))`,
    overflowY: "auto" as const,
    overscrollBehavior: "contain" as const,
    touchAction: "pan-y" as const,
  };
};

export type MenuNavItem = { disabled?: boolean };

/**
 * Roving focus over the enabled rows only, wrapping at both ends. Returns -1
 * when a menu has nothing focusable (every row disabled).
 */
export const nextEnabledIndex = (items: readonly MenuNavItem[], from: number, delta: number): number => {
  const count = items.length;
  if (count === 0) return -1;
  for (let step = 1; step <= count; step += 1) {
    const index = (((from + delta * step) % count) + count) % count;
    if (!items[index]?.disabled) return index;
  }
  return -1;
};

export const firstEnabledIndex = (items: readonly MenuNavItem[]): number =>
  nextEnabledIndex(items, items.length - 1, 1);

export const lastEnabledIndex = (items: readonly MenuNavItem[]): number => nextEnabledIndex(items, 0, -1);
