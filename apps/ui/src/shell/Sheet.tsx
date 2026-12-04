import type { ReactNode } from "react";

/**
 * The work: one rounded sheet inset 8px from the frame's edges (v1's sheet). A column beside it already is
 * that 8px where it stands, so the sheet drops its margin on that side (the frame's data attributes). Native scroll
 * anchoring is off so a sidebar/viewport reflow keeps the scroll offset instead of jumping to another line. It scrolls
 * up and down only: text wraps, and anything wider (a table, a code block) scrolls inside its own box.
 */
export function Sheet({ children, label }: { children: ReactNode; label: string }) {
  return (
    <main
      aria-label={label}
      className="prism-sheet m-2 min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto [overflow-anchor:none] rounded-lg bg-sheet group-data-[panel=on]/frame:md:ml-0 group-data-[recents=on]/frame:md:mr-0 max-sm:rounded-md"
    >
      {children}
    </main>
  );
}
