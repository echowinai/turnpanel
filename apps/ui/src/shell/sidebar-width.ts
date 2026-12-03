/** Desktop app-panel width shared by Electron and the browser/PWA renderer. */
export const DEFAULT_SIDEBAR_WIDTH_PX = 240;
export const MIN_SIDEBAR_WIDTH_PX = 220;
export const MAX_SIDEBAR_WIDTH_PX = 480;

/** Keep persisted and interactive values finite and inside the usable range. */
export const normalizeSidebarWidth = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SIDEBAR_WIDTH_PX;
  }
  return Math.round(Math.min(MAX_SIDEBAR_WIDTH_PX, Math.max(MIN_SIDEBAR_WIDTH_PX, value)));
};

/**
 * Right rail (system-stats column) width, the resizable counterpart of the
 * left panel above. This is the ONE owner of the 256 default: use-edge-swipe.ts's
 * `RIGHT_DRAWER_WIDTH_PX`/`STATS_EXPANDED_WIDTH_PX` import it rather than
 * re-typing the literal, because the mobile drawer's fixed geometry and the
 * desktop rail's default expanded width are the same fact.
 *
 * MIN is 220 (not the left panel's own 220 restated, SystemStats' expanded
 * column was checked at this width: every row uses `min-w-0`/`truncate` or a
 * responsive grid with a `1fr` track, so nothing clips or forces horizontal
 * scroll down to 220). MAX matches the left panel's 480 ceiling.
 */
export const DEFAULT_RIGHT_SIDEBAR_WIDTH_PX = 256;
export const MIN_RIGHT_SIDEBAR_WIDTH_PX = 220;
export const MAX_RIGHT_SIDEBAR_WIDTH_PX = 480;

/** Keep persisted and interactive values finite and inside the usable range. */
export const normalizeRightSidebarWidth = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_RIGHT_SIDEBAR_WIDTH_PX;
  }
  return Math.round(Math.min(MAX_RIGHT_SIDEBAR_WIDTH_PX, Math.max(MIN_RIGHT_SIDEBAR_WIDTH_PX, value)));
};
