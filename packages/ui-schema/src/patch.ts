import type { Surface, SurfacePatch, Unit } from "./surface.js";
import { eachUnit, type SurfaceValidation, validateSurface } from "./validate.js";

function clone<T>(value: T): T {
  // JSON is all a surface is made of, so a round trip is an exact deep copy.
  return JSON.parse(JSON.stringify(value)) as T;
}

function removeUnit(parent: Unit, id: string): boolean {
  if (!parent.children) return false;
  const index = parent.children.findIndex((c) => c.id === id);
  if (index >= 0) {
    parent.children.splice(index, 1);
    return true;
  }
  return parent.children.some((c) => removeUnit(c, id));
}

/**
 * Applies a `ui.update` patch (surfaces.md §1) and validates the result, so a patch can't produce a surface
 * that `ui.show` would have refused. The input is not changed.
 */
export function applyPatch(surface: Surface, patch: SurfacePatch): SurfaceValidation {
  const next = clone(surface);
  if (patch.layout) next.layout = patch.layout;
  if (patch.root) next.root = clone(patch.root) as Unit;
  if (patch.data) {
    const data = { ...(next.data ?? {}) };
    for (const [key, value] of Object.entries(patch.data)) {
      if (value === null) delete data[key];
      else data[key] = clone(value);
    }
    next.data = data;
  }
  if (patch.units) {
    const byId = new Map<string, Unit>();
    for (const unit of eachUnit(next.root)) if (unit.id) byId.set(unit.id, unit);
    for (const [id, change] of Object.entries(patch.units)) {
      const unit = byId.get(id);
      if (!unit) {
        return {
          ok: false,
          issues: [
            {
              path: `units.${id}`,
              message: `No unit has the id "${id}". Give a unit an id to update it later.`,
            },
          ],
          stats: { units: 0, depth: 0 },
        };
      }
      if (change === null) {
        if (unit === next.root) {
          return {
            ok: false,
            issues: [
              { path: `units.${id}`, message: "The root unit can't be removed. Replace it with root." },
            ],
            stats: { units: 0, depth: 0 },
          };
        }
        removeUnit(next.root, id);
        continue;
      }
      for (const [key, value] of Object.entries(change)) {
        if (key === "type" || key === "id") continue;
        if (value === null) delete unit[key];
        else unit[key] = clone(value);
      }
    }
  }
  return validateSurface(next);
}
