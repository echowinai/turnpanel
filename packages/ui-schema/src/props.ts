import { resolveBindings } from "./binding.js";
import type { Surface, Unit } from "./surface.js";
import { UNIT_SPECS } from "./units.js";
import { propsOf } from "./validate.js";

/**
 * The props a renderer draws: bindings resolved and the schema's defaults applied. Call it only on a
 * validated surface; it throws if the unit isn't valid.
 */
export function unitProps(unit: Unit, surface: Surface): Record<string, unknown> {
  const resolved = resolveBindings(propsOf(unit), surface.data);
  return UNIT_SPECS[unit.type].props.parse(resolved) as Record<string, unknown>;
}
