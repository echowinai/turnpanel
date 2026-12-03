import { useCallback, useState } from "react";
import { type SidebarPage, sidebarPages, useSidebarPage } from "../recents/pages";
import { useEdgeSwipe } from "./edge-swipe";
import { personKey, useMedia, usePersisted, usePersistedForSpace } from "./persist";
import {
  DEFAULT_RIGHT_SIDEBAR_WIDTH_PX,
  DEFAULT_SIDEBAR_WIDTH_PX,
  normalizeRightSidebarWidth,
  normalizeSidebarWidth,
} from "./sidebar-width";

/** Layout follows CSS viewport width, independently of touch input and installed-PWA mode. */
export const BELOW_MD = "(max-width: 767.98px)";

/** The frame's two side columns: what is open, how wide, and the narrow-window forms of each. */
export function useFrameLayout(
  personId: string,
  options: { spaceId?: string; pages?: readonly SidebarPage[] } = {},
) {
  const { spaceId, pages = sidebarPages } = options;
  const belowMd = useMedia(BELOW_MD);

  // Remembered per person in this browser, like v1's collapse flags and column widths.
  const [leftOpen, setLeftOpen] = usePersisted(personKey(personId, "panelOpen"), true);
  // The right column's open state belongs to the space; outside one the last global choice stands.
  const [rightOpen, setRightOpen] = usePersistedForSpace(personId, "recentsOpen", spaceId, true);
  const [storedPanelWidth, setStoredPanelWidth] = usePersisted<number>(
    personKey(personId, "panelWidth"),
    DEFAULT_SIDEBAR_WIDTH_PX,
  );
  const [storedRecentsWidth, setStoredRecentsWidth] = usePersisted<number>(
    personKey(personId, "recentsWidth"),
    DEFAULT_RIGHT_SIDEBAR_WIDTH_PX,
  );
  // While a handle is dragged the width follows the pointer without being written on every sample.
  const [dragPanelWidth, setDragPanelWidth] = useState<number | null>(null);
  const [dragRecentsWidth, setDragRecentsWidth] = useState<number | null>(null);
  const panelWidth = dragPanelWidth ?? normalizeSidebarWidth(storedPanelWidth);
  const recentsWidth = dragRecentsWidth ?? normalizeRightSidebarWidth(storedRecentsWidth);
  const commitPanelWidth = useCallback(
    (w: number) => {
      setStoredPanelWidth(normalizeSidebarWidth(w));
      setDragPanelWidth(null);
    },
    [setStoredPanelWidth],
  );
  const commitRecentsWidth = useCallback(
    (w: number) => {
      setStoredRecentsWidth(normalizeRightSidebarWidth(w));
      setDragRecentsWidth(null);
    },
    [setStoredRecentsWidth],
  );

  // One overlay at a time: the drawer (or floating panel) and the recents sheet (or floating column).
  const [navOpen, setNavOpen] = useState(false);
  const [statsOpen, setStatsOpen] = useState(false);
  const closeNav = useCallback(() => setNavOpen(false), []);
  const closeStats = useCallback(() => setStatsOpen(false), []);

  const recentsCollapsed = !rightOpen;
  // Keep drawer intent while it is docked. Returning to the outer screen restores the same panel.

  // The right column's current page, shared by its desktop form and the phone pager.
  const page = useSidebarPage(personId, spaceId, pages);
  const { setId: setPageId } = page;
  const setRightPage = useCallback(
    (index: number) => {
      const id = pages[index]?.id;
      if (id) setPageId(id);
    },
    [setPageId, pages],
  );

  const swipe = useEdgeSwipe({
    openLeft: () => {
      if (!belowMd) {
        setLeftOpen(true);
        return;
      }
      setStatsOpen(false);
      setNavOpen(true);
    },
    openRight: () => {
      if (!belowMd) {
        setRightOpen(true);
        return;
      }
      setNavOpen(false);
      setStatsOpen(true);
    },
    closeLeft: () => (belowMd ? closeNav() : setLeftOpen(false)),
    closeRight: () => (belowMd ? closeStats() : setRightOpen(false)),
    leftOpen: belowMd ? navOpen : leftOpen,
    rightOpen: belowMd ? statsOpen : rightOpen,
    rightPages: pages.length,
    rightPage: page.index,
    setRightPage,
    leftEnabled: true,
    rightEnabled: true,
    docked: !belowMd,
  });

  /** Cmd/Ctrl+B and the title bar: collapse the column where it stands, open or close the drawer where it floats. */
  const toggleLeft = useCallback(() => {
    if (belowMd) {
      setStatsOpen(false);
      setNavOpen((v) => !v);
      return;
    }
    setLeftOpen((v) => !v);
  }, [belowMd, setLeftOpen]);
  /** Expand only: a rail icon pressed while the column is tucked must never close an open one. */
  const showLeft = useCallback(() => {
    if (belowMd) {
      setStatsOpen(false);
      setNavOpen(true);
      return;
    }
    setLeftOpen(true);
  }, [belowMd, setLeftOpen]);
  const toggleRight = useCallback(() => {
    if (belowMd) {
      setNavOpen(false);
      setStatsOpen((v) => !v);
      return;
    }
    setRightOpen((v) => !v);
  }, [belowMd, setRightOpen]);
  const showRecent = useCallback(() => {
    setPageId("recents");
    if (belowMd) {
      setNavOpen(false);
      setStatsOpen(true);
    } else setRightOpen(true);
  }, [belowMd, setPageId, setRightOpen]);
  const toggleStatsRail = useCallback(() => {
    setRightOpen((v) => !v);
  }, [setRightOpen]);

  return {
    belowMd,
    leftOpen,
    rightOpen,
    panelWidth,
    recentsWidth,
    setPanelWidth: setDragPanelWidth,
    setRecentsWidth: setDragRecentsWidth,
    commitPanelWidth,
    commitRecentsWidth,
    recentsCollapsed,
    navOpen,
    setNavOpen,
    closeNav,
    statsOpen,
    setStatsOpen,
    closeStats,
    swipe,
    page,
    toggleLeft,
    showLeft,
    toggleRight,
    toggleStatsRail,
    showRecent,
  };
}

export type FrameLayout = ReturnType<typeof useFrameLayout>;
