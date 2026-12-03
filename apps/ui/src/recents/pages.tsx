import type { Space } from "@turnpanel/api";
import { type ReactNode, useCallback } from "react";
import { usePersistedForSpace } from "../shell/persist";
import { normalizePageId } from "./page-nav";
import { RecentsPage } from "./RecentsPage";
import { WidgetsPage } from "./WidgetsPage";

/** What a page is given by the column that shows it. */
export interface PageContext {
  spaces: Space[];
  /** A drawer closes when a row is picked. */
  onNavigate?: () => void;
  /** The column's fold (or the drawer's close): every page's header carries it. */
  onToggle?: () => void;
}

/**
 * One page of the right column. Add a definition to `sidebarPages` to make a page: the stable id is what a person's
 * choice is remembered by, so it never changes once shipped; the order here is the order of the dots, left to right.
 */
export interface SidebarPage {
  id: string;
  title: string;
  /** A short emoji (or any short string), or an element such as an app's icon, drawn on the page's tab. */
  icon: ReactNode;
  /** Kept mounted only while it is the current page or next to it (an app page: it is a running frame). */
  mountNear?: boolean;
  render: (context: PageContext) => ReactNode;
}

export const sidebarPages: readonly SidebarPage[] = [
  { id: "recents", title: "Recent jobs", icon: "🕘", render: (c) => <RecentsPage {...c} /> },
  { id: "widgets", title: "Widgets", icon: "🧩", render: (c) => <WidgetsPage {...c} /> },
];

export const sidebarPageIds: readonly string[] = sidebarPages.map((page) => page.id);

/** Where the column is, remembered per person and per space in this browser. */
export interface SidebarPageState {
  id: string;
  index: number;
  setId: (id: string) => void;
  /** The pages this column shows now, in order. */
  pages: readonly SidebarPage[];
}

/**
 * The current page, kept per space (a space that has none yet starts on the page last chosen anywhere). A stored
 * page that is not in `pages` (removed since) shows the first one without being forgotten.
 */
export function useSidebarPage(
  personId: string,
  spaceId?: string,
  pages: readonly SidebarPage[] = sidebarPages,
): SidebarPageState {
  const [stored, setStored] = usePersistedForSpace<unknown>(
    personId,
    "sidebarPage",
    spaceId,
    sidebarPageIds[0],
  );
  const ids = pages.map((p) => p.id);
  const id = normalizePageId(stored, ids);
  const setId = useCallback(
    (next: string) =>
      setStored(
        normalizePageId(
          next,
          pages.map((p) => p.id),
        ),
      ),
    [setStored, pages],
  );
  return { id, index: ids.indexOf(id), setId, pages };
}
