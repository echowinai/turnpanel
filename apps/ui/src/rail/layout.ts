import type { Space } from "@turnpanel/api";

/** The person's own arrangement of the rail (screens.md section 1): ids in order, and the ones moved to More. */
export interface RailLayout {
  order: string[];
  more: string[];
}

export type Zone = "rail" | "more";

export interface Arranged {
  /** Spaces in the person's main order. */
  rail: Space[];
  /** Spaces previously placed in More, in order. */
  more: Space[];
}

/**
 * Applies a layout to the spaces the person can reach. Spaces the layout doesn't know (newly granted) go at the
 * end of the rail, in the server's order; ids that no longer exist are ignored.
 */
export function arrange(spaces: readonly Space[], layout: RailLayout): Arranged {
  // Regular and local spaces share the rail; Computer has its own place at the top (screens.md section 1), and the
  // Director space has the Director tile (director.md section 11).
  const regular = spaces.filter((s) => s.kind !== "super" && s.kind !== "director");
  const byId = new Map(regular.map((s) => [s.id, s]));
  const moreIds = new Set(layout.more);
  const seen = new Set<string>();
  const ordered: Space[] = [];
  for (const id of layout.order) {
    const space = byId.get(id);
    if (space && !seen.has(id)) {
      seen.add(id);
      ordered.push(space);
    }
  }
  for (const id of layout.more) {
    const space = byId.get(id);
    if (space && !seen.has(id)) {
      seen.add(id);
      ordered.push(space);
    }
  }
  for (const space of regular) if (!seen.has(space.id)) ordered.push(space);
  const more = ordered.filter((s) => moreIds.has(s.id));
  return { rail: ordered.filter((s) => !moreIds.has(s.id)), more };
}

/** The layout that says exactly what `arranged` shows, so one drag writes a complete picture. */
export const toLayout = (arranged: Arranged): RailLayout => ({
  order: [...arranged.rail, ...arranged.more].map((s) => s.id),
  more: arranged.more.map((s) => s.id),
});

/**
 * Moves one space to `zone`, in front of `targetId`, or to the end when `targetId` is null. Dropping on itself
 * returns the same object so the caller can skip the write.
 */
export function moveSpace(arranged: Arranged, id: string, zone: Zone, targetId: string | null): Arranged {
  if (targetId === id) return arranged;
  const moving = [...arranged.rail, ...arranged.more].find((s) => s.id === id);
  if (!moving) return arranged;
  const rail = arranged.rail.filter((s) => s.id !== id);
  const more = arranged.more.filter((s) => s.id !== id);
  const list = zone === "rail" ? rail : more;
  const at = targetId === null ? list.length : list.findIndex((s) => s.id === targetId);
  list.splice(at < 0 ? list.length : at, 0, moving);
  return { rail, more };
}
