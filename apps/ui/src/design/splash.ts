import type { CSSProperties } from "react";

/** The splash colours a space can own; the tokens live in index.css. */
export const SWATCHES = ["azure", "mint", "amber", "coral", "violet", "slate"] as const;
export type Swatch = (typeof SWATCHES)[number];

/**
 * A space has no chosen colour in the API yet (`space` carries a name and an icon only), so each one gets a
 * stable colour from its id. When spaces gain a colour field, this is the one place that changes.
 */
export function swatchFor(spaceId: string): Swatch {
  let hash = 2166136261;
  for (let i = 0; i < spaceId.length; i++) {
    hash = Math.imul(hash ^ spaceId.charCodeAt(i), 16777619) >>> 0;
  }
  return SWATCHES[hash % SWATCHES.length] as Swatch;
}

/** Style that makes everything inside use this space's splash. */
export function splashStyle(swatch: Swatch): CSSProperties {
  return {
    "--color-splash": `var(--color-swatch-${swatch})`,
    "--color-splash-ink": `var(--color-swatch-${swatch}-ink)`,
    "--color-link": `var(--color-swatch-${swatch}-link)`,
  } as CSSProperties;
}

/** The tile's own tint: a 14% mix of the splash into the surface it sits on (mixed in oklab, never oklch). */
export const TILE_TINT = "color-mix(in oklab, var(--color-splash) 14%, var(--color-rail))";
