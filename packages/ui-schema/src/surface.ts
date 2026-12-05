import { z } from "zod";
import { ID_PATTERN, SURFACE_LIMITS as L } from "./limits.js";
import type { UnitType } from "./units.js";

/** A unit as it travels: a `type`, an optional `id`, its props beside them, and children. Props are checked per type. */
export interface Unit {
  type: UnitType;
  id?: string;
  children?: Unit[];
  [prop: string]: unknown;
}

export const SURFACE_LAYOUTS = ["single", "tiled"] as const;
export type SurfaceLayout = (typeof SURFACE_LAYOUTS)[number];
export const surfaceLayoutSchema = z.enum(SURFACE_LAYOUTS);

export interface Surface {
  version: 1;
  /** Default container pane mode: one unified sheet or a tiled bento grid. */
  layout?: SurfaceLayout;
  /** Optional emoji or built-in icon name for the container pane header. */
  icon?: string;
  root: Unit;
  data?: Record<string, unknown>;
}

export const SURFACE_VERSION = 1;

/**
 * The outer shape only. Units are checked by `validateSurface`, which knows each type's props and can name
 * the path of what's wrong; a recursive zod schema would report the first failure with a worse message.
 */
export const surfaceEnvelope = z.object({
  version: z.literal(SURFACE_VERSION, { error: "Set version to 1." }),
  layout: surfaceLayoutSchema.optional(),
  icon: z.string().min(1).max(16).optional(),
  root: z.record(z.string(), z.unknown()),
  data: z.record(z.string(), z.unknown()).optional(),
});

/** What `ui.update` sends: shallow data changes, per-unit prop changes, layout change, or a whole new root. */
export const surfacePatchSchema = z
  .strictObject({
    layout: surfaceLayoutSchema.optional(),
    /** Keys to set in `data`; a `null` removes the key. */
    data: z.record(z.string(), z.unknown()).optional(),
    /**
     * By unit id: an object of props to merge (`null` removes a prop; `children` replaces the unit's children),
     * or `null` to remove the unit.
     */
    units: z.record(z.string().regex(ID_PATTERN), z.record(z.string(), z.unknown()).nullable()).optional(),
    root: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((p) => p.layout || p.data || p.units || p.root, "A patch changes layout, data, units or root.");
export type SurfacePatch = z.infer<typeof surfacePatchSchema>;

export const surfaceId = z.string().regex(/^srf_[0-9a-z]{26}$/);

export function dataSize(data: unknown): number {
  return data === undefined ? 0 : JSON.stringify(data).length;
}

export const TOO_BIG = `The data object is over ${L.maxDataBytes / 1024} KiB. Keep a table's rows to what is shown, and put bigger data in a file.`;
