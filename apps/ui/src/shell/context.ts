import type { Space } from "@turnpanel/api";
import { createContext, useContext } from "react";
import { useOutletContext } from "react-router";

/** What the signed-in frame hands to every page beside it. */
export const useShellSpaces = () => useOutletContext<{ spaces: Space[] }>();

/** The frame's two side columns: open state, remembered per person, and the narrow-window forms of each. */
export interface ShellLayout {
  /** The space panel is showing as a column (wide) or the drawer is open (narrow). */
  panelVisible: boolean;
  /** Wide enough for the panel to sit beside the sheet. */
  panelInline: boolean;
  /** Narrow windows: the panel as a drawer. */
  panelDrawerOpen: boolean;
  setPanelDrawerOpen: (open: boolean) => void;
  toggleLeft: () => void;
  recentsVisible: boolean;
  recentsInline: boolean;
  recentsSheetOpen: boolean;
  setRecentsSheetOpen: (open: boolean) => void;
  toggleRight: () => void;
}

export const ShellLayoutContext = createContext<ShellLayout | null>(null);

export function useShellLayout(): ShellLayout {
  const layout = useContext(ShellLayoutContext);
  if (!layout) throw new Error("useShellLayout needs the signed-in frame around it.");
  return layout;
}

/** Opens the New space dialog the signed-in frame owns (spaces/NewSpaceDialog.tsx); null outside the frame. */
export const NewSpaceContext = createContext<(() => void) | null>(null);

export const useOpenNewSpace = (): (() => void) | null => useContext(NewSpaceContext);
