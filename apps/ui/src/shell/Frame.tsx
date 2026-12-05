import { ChevronDoubleLeftIcon, ChevronDoubleRightIcon } from "@heroicons/react/24/outline";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AppVisibility } from "../apps/warm";
import { AnimatePresence, m, springs } from "../motion";
import type { SidebarPageState } from "../recents/pages";
import type { PagerSlot } from "../recents/SidebarPages";
import { SidebarDragContext } from "./drag-context";
import { DRAWER_WIDTH_CSS, drawerMotionStyle, STATS_COLLAPSED_WIDTH_PX } from "./edge-swipe";
import type { FrameLayout } from "./frame-layout";
import { ResizeHandle, useColumnResize } from "./resize";
import {
  MAX_RIGHT_SIDEBAR_WIDTH_PX,
  MAX_SIDEBAR_WIDTH_PX,
  MIN_RIGHT_SIDEBAR_WIDTH_PX,
  MIN_SIDEBAR_WIDTH_PX,
  normalizeRightSidebarWidth,
  normalizeSidebarWidth,
} from "./sidebar-width";

const PANEL_DRAWER_ID = "mobile-nav-drawer-panel";
const RECENTS_DRAWER_ID = "mobile-recents-drawer-panel";
/** Top of the phone drawers: below the 40px title bar, optional 10px colour strip, and safe-area inset. */
const DRAWER_TOP = "calc(2.5rem + var(--title-bar-strip-h, 0px) + var(--safe-top, 0px))";

/**
 * Width reflows the sheet without ever going negative (a bouncy spring on width overshoots past 0 on close),
 * while scaleX and opacity carry the overshoot. origin-left keeps the rail-facing edge planted.
 */
const widthSpring = { type: "spring" as const, stiffness: 380, damping: 32, mass: 0.85 };
const panelTransition = { width: widthSpring, scaleX: springs.bouncy, opacity: springs.bouncy };

export interface RecentsSlot {
  collapsed: boolean;
  onToggle: () => void;
  onNavigate?: () => void;
  /** The column's width, for the form that stands beside the sheet. */
  width?: number;
  /** The drawer form fills its box. */
  fillWidth?: boolean;
  /** Which page of the right column is showing, one record for every form of the column. */
  page: SidebarPageState;
  /** The phone drawer's form: its strip of pages is the swipe pager's. */
  pager?: PagerSlot;
}

export interface FrameProps {
  layout: FrameLayout;
  renderRail: (slot: { drawer: boolean; onNavigate?: () => void }) => ReactNode;
  /** Absent outside a space: the column is not tucked, it is absent. */
  renderPanel: ((slot: { onNavigate?: () => void }) => ReactNode) | null;
  renderRecents: (slot: RecentsSlot) => ReactNode;
  /** The space's splash colour for the panel column. */
  panelStyle?: CSSProperties;
  /** What floats over the sheet's bottom left corner (the update card), out of flow so it never takes room. */
  notice?: ReactNode;
  children: ReactNode;
}

const scrim = "bg-scrim";

/**
 * The body of the signed-in frame (v1's Panels.tsx): on md and wider the rail, a springy resizable panel column,
 * the sheet, and the recents column that folds to a thin strip; below md the rail and panel are one full-bleed
 * drawer that follows the finger (edge-swipe.ts), and below md the recents column is the same on the right,
 * a pager of the main window and the column's pages.
 */
export function Frame({
  layout,
  renderRail,
  renderPanel,
  renderRecents,
  panelStyle,
  notice,
  children,
}: FrameProps) {
  const l = layout;
  const panelColumn = renderPanel !== null && l.leftOpen;
  const panelResize = useColumnResize({
    width: l.panelWidth,
    edge: "right",
    min: MIN_SIDEBAR_WIDTH_PX,
    max: MAX_SIDEBAR_WIDTH_PX,
    normalize: normalizeSidebarWidth,
    onChange: l.setPanelWidth,
    onCommit: l.commitPanelWidth,
  });
  const recentsResize = useColumnResize({
    width: l.recentsWidth,
    edge: "left",
    min: MIN_RIGHT_SIDEBAR_WIDTH_PX,
    max: MAX_RIGHT_SIDEBAR_WIDTH_PX,
    normalize: normalizeRightSidebarWidth,
    onChange: l.setRecentsWidth,
    onCommit: l.commitRecentsWidth,
  });

  // Collapsing from the drawer's own edge removes the focused button with it, so focus goes back to the title-bar
  // toggle that owns the drawer rather than falling to the page.
  const collapseDrawer = useCallback(() => {
    l.closeNav();
    document.querySelector<HTMLElement>("[data-nav-toggle]")?.focus();
  }, [l.closeNav]);
  const collapseRecentsDrawer = useCallback(() => {
    l.closeStats();
    document.querySelector<HTMLElement>("[data-recents-toggle]")?.focus();
  }, [l.closeStats]);

  const { swipe } = l;
  const recentsOnRight = !l.belowMd;
  // Once opened, the phone's right drawer stays mounted, shut and out of sight, so an app on one of its pages stays
  // warm (apps/warm.ts) and the drawer opens on it as it was.
  const [rightKept, setRightKept] = useState(swipe.rightVisible);
  useEffect(() => {
    if (swipe.rightVisible) setRightKept(true);
  }, [swipe.rightVisible]);

  return (
    <div
      className="responsive-frame group/frame relative flex min-h-0 flex-1"
      data-panel={panelColumn ? "on" : "off"}
      data-recents={recentsOnRight ? "on" : "off"}
    >
      {/* md and wider: rail and panel are two permanent columns; collapsing hides the panel and the rail stays.
          Below md the column is hidden and the mobile drawers render the sidebars, so skip mounting a duplicate
          hidden copy of the rail and space panel on phones. */}
      <div className="frame-navigation hidden h-full shrink-0 md:flex">
        {l.belowMd ? null : renderRail({ drawer: false })}
        <AnimatePresence initial={false}>
          {panelColumn ? (
            <m.div
              key="panel-column"
              style={panelStyle}
              initial={{ width: 0, opacity: 0, scaleX: 0.92 }}
              animate={{ width: l.panelWidth, opacity: 1, scaleX: 1 }}
              exit={{ width: 0, opacity: 0, scaleX: 0.92 }}
              transition={
                panelResize.resizing ? { width: { duration: 0 }, scaleX: { duration: 0 } } : panelTransition
              }
              className="relative h-full shrink-0 origin-left overflow-hidden"
            >
              <div className="h-full overflow-hidden" style={{ width: l.panelWidth }}>
                {l.belowMd ? null : renderPanel?.({})}
              </div>
              <ResizeHandle
                label="Resize left sidebar"
                edge="right"
                width={l.panelWidth}
                min={MIN_SIDEBAR_WIDTH_PX}
                max={MAX_SIDEBAR_WIDTH_PX}
                resize={panelResize}
              />
            </m.div>
          ) : null}
        </AnimatePresence>
      </div>
      {/* Below md: nothing is pinned. One swipe from anywhere pulls the whole sidebar in, rail and panel
          together, edge to edge. The drawer is painted by the swipe hook on every sample, not by React. */}
      {swipe.leftVisible
        ? createPortal(
            <div className="md:hidden">
              <div
                className={`fixed inset-x-0 bottom-0 z-[60] ${scrim}`}
                ref={swipe.registerLeftScrim}
                style={{
                  top: DRAWER_TOP,
                  opacity: 0,
                  pointerEvents: l.navOpen || swipe.dragging ? "auto" : "none",
                }}
                onClick={l.closeNav}
                aria-hidden="true"
              />
              <div
                className="frame-left-drawer fixed bottom-0 left-0 z-[70] flex bg-frame shadow-float will-change-transform"
                ref={swipe.registerLeftPanel}
                style={{
                  top: DRAWER_TOP,
                  width: DRAWER_WIDTH_CSS,
                  pointerEvents: l.navOpen || swipe.dragging ? "auto" : "none",
                  ...drawerMotionStyle(0, "left", false),
                  ...panelStyle,
                }}
              >
                <SidebarDragContext.Provider value={false}>
                  <div className="h-full shrink-0 border-r border-line bg-rail">
                    {renderRail({ drawer: true, onNavigate: l.closeNav })}
                  </div>
                  <div className="h-full min-w-0 grow bg-frame" id={PANEL_DRAWER_ID}>
                    {renderPanel?.({ onNavigate: l.closeNav })}
                  </div>
                </SidebarDragContext.Provider>
                {/* With no page left beside the drawer to tap, dismissal lives on its own right edge: a thin 20px
                    strip (its full height keeps it easy to hit, and a swipe closes it too) plus the safe-area inset, in flow so it never covers
                    a row. */}
                <button
                  type="button"
                  onClick={collapseDrawer}
                  aria-label="Collapse sidebar"
                  aria-expanded
                  aria-controls={PANEL_DRAWER_ID}
                  title="Collapse sidebar"
                  data-mobile-drawer-collapse
                  className="flex h-full w-[calc(1.25rem+env(safe-area-inset-right))] shrink-0 items-center justify-center border-l border-line bg-rail pr-[env(safe-area-inset-right)] text-ink-muted transition-colors duration-100 hover:text-ink active:bg-wash"
                >
                  <ChevronDoubleLeftIcon className="size-4" aria-hidden="true" />
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}

      {/* The sheet's own margins come from the columns beside it (see Sheet): the columns' gutters are the sheet's.
          The notice (an offered update) floats over the sheet's bottom left corner: out of flow, so showing or
          dismissing it never moves or resizes anything, and right of the rail and panel whether they are open,
          folded or absent, so it never covers their bottom controls. It sits above the sheet's own layers (z-40) but
          under dialogs, menus and the phone drawer and its scrim, which slide over it; it clears the bottom safe area
          and steps aside while the soft keyboard is up. */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
        <div
          data-frame-notice=""
          className="absolute inset-x-2 bottom-[calc(0.5rem+var(--safe-bottom,0px))] z-40 empty:hidden sm:right-auto sm:w-[min(22rem,calc(100%-1rem))] group-data-[panel=on]/frame:md:left-0 [.keyboard-open_&]:hidden"
        >
          {notice}
        </div>
      </div>

      {/* md and wider: the recents column springs between its thin strip and the persisted width, glued to the
          right edge so the overshoot reads outward. `isolate` scopes the handle's z-index to the column. */}
      <m.div
        className="relative isolate hidden h-full shrink-0 origin-right justify-end overflow-hidden md:flex"
        initial={false}
        animate={{ width: l.recentsCollapsed ? STATS_COLLAPSED_WIDTH_PX : l.recentsWidth }}
        transition={recentsResize.resizing ? { width: { duration: 0 } } : springs.bouncy}
      >
        {/* Below md this column isn't drawn (the drawer is), so skip mounting a duplicate hidden recents tree. */}
        {recentsOnRight ? (
          <AppVisibility visible={recentsOnRight}>
            {renderRecents({
              collapsed: l.recentsCollapsed,
              onToggle: l.toggleStatsRail,
              width: l.recentsWidth,
              page: l.page,
            })}
          </AppVisibility>
        ) : null}
        {l.recentsCollapsed ? null : (
          <ResizeHandle
            label="Resize right sidebar"
            edge="left"
            width={l.recentsWidth}
            min={MIN_RIGHT_SIDEBAR_WIDTH_PX}
            max={MAX_RIGHT_SIDEBAR_WIDTH_PX}
            resize={recentsResize}
          />
        )}
      </m.div>
      {/* Below md the column is hidden; the title bar's clock opens it as a full-bleed right drawer, mirroring the left. */}
      {swipe.rightVisible || rightKept
        ? createPortal(
            <div
              className="md:hidden"
              inert={!swipe.rightVisible}
              style={swipe.rightVisible ? undefined : { visibility: "hidden" }}
            >
              <div
                className={`fixed inset-x-0 bottom-0 z-[60] ${scrim}`}
                ref={swipe.registerRightScrim}
                style={{
                  top: DRAWER_TOP,
                  opacity: 0,
                  pointerEvents: l.statsOpen || swipe.dragging ? "auto" : "none",
                }}
                onClick={l.closeStats}
                aria-hidden="true"
              />
              <div
                className="frame-right-drawer fixed bottom-0 right-0 z-[70] flex bg-frame shadow-float will-change-transform"
                ref={swipe.registerRightPanel}
                style={{
                  top: DRAWER_TOP,
                  width: DRAWER_WIDTH_CSS,
                  pointerEvents: l.statsOpen || swipe.dragging ? "auto" : "none",
                  ...drawerMotionStyle(0, "right", false),
                }}
              >
                <button
                  type="button"
                  onClick={collapseRecentsDrawer}
                  aria-label="Collapse sidebar"
                  aria-expanded
                  aria-controls={RECENTS_DRAWER_ID}
                  title="Collapse sidebar"
                  data-mobile-recents-drawer-collapse
                  className="flex h-full w-[calc(1.25rem+env(safe-area-inset-left))] shrink-0 items-center justify-center bg-frame pl-[env(safe-area-inset-left)] text-ink-muted transition-colors duration-100 hover:text-ink active:bg-wash"
                >
                  <ChevronDoubleRightIcon className="size-4" aria-hidden="true" />
                </button>
                <div className="h-full min-w-0 grow" id={RECENTS_DRAWER_ID}>
                  <AppVisibility visible={swipe.rightVisible}>
                    {renderRecents({
                      collapsed: false,
                      onToggle: l.closeStats,
                      onNavigate: l.closeStats,
                      fillWidth: true,
                      page: l.page,
                      pager: { registerStrip: swipe.registerRightStrip, onMain: l.closeStats },
                    })}
                  </AppVisibility>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
