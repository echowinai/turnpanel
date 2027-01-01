export { bindingPath, lookup, resolveBindings } from "./binding.js";
export { ID_PATTERN, SURFACE_LIMITS } from "./limits.js";
export {
  checkOutcome,
  describeOutcome,
  type OutcomeCheck,
  type SurfaceOutcome,
  surfaceOutcome,
  TRUSTED_UNITS,
  type TrustedUnitType,
} from "./outcomes.js";
export { applyPatch } from "./patch.js";
export { unitProps } from "./props.js";
export {
  dataSize,
  SURFACE_LAYOUTS,
  SURFACE_VERSION,
  type Surface,
  type SurfaceLayout,
  type SurfacePatch,
  surfaceEnvelope,
  surfaceId,
  surfaceLayoutSchema,
  surfacePatchSchema,
  type Unit,
} from "./surface.js";
export { type InlineSegment, type InlineTag, parseInlineTags, tagToSurface } from "./tags.js";
export {
  CHART_VARIANTS,
  type ChartVariant,
  hrefSchema,
  ICONS,
  type IconName,
  INPUT_UNIT_TYPES,
  INTERACTIVE_WIDGET_TYPES,
  routeSchema,
  type SurfaceTextProps,
  spacePathSchema,
  UNIT_SPECS,
  UNIT_TYPES,
  type UnitCategory,
  type UnitType,
  unitTypeSchema,
} from "./units.js";
export {
  describeIssues,
  eachUnit,
  propsOf,
  type SurfaceIssue,
  type SurfaceStats,
  type SurfaceValidation,
  validateSurface,
} from "./validate.js";
