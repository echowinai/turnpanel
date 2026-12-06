import { type MissingBinding, resolveBindings } from "./binding.js";
import { ID_PATTERN, SURFACE_LIMITS as L } from "./limits.js";
import { dataSize, type Surface, surfaceEnvelope, TOO_BIG, type Unit } from "./surface.js";
import { UNIT_SPECS, UNIT_TYPES, type UnitType } from "./units.js";

export interface SurfaceIssue {
  /** Where, in the document: `root.children[2].props` style, like `root.children.2.label`. */
  path: string;
  /** One sentence for the agent that wrote the document: what is wrong and how to fix it. */
  message: string;
}

export interface SurfaceStats {
  units: number;
  depth: number;
}

export type SurfaceValidation =
  | { ok: true; surface: Surface; stats: SurfaceStats }
  | { ok: false; issues: SurfaceIssue[]; stats: SurfaceStats };

const RESERVED = new Set(["type", "id", "children"]);

/** The props of a unit: everything except `type`, `id` and `children`. */
export function propsOf(unit: Unit): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(unit)) if (!RESERVED.has(k)) out[k] = v;
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Checks a surface document and says everything wrong with it at once, so the agent fixes it in one go
 * (surfaces.md §2). Never throws. Pure: no renderer, no DOM.
 */
export function validateSurface(input: unknown): SurfaceValidation {
  const issues: SurfaceIssue[] = [];
  const stats: SurfaceStats = { units: 0, depth: 0 };
  const add = (path: string, message: string) => {
    if (issues.length < L.maxIssues) issues.push({ path, message });
  };

  const envelope = surfaceEnvelope.safeParse(input);
  if (!envelope.success) {
    for (const i of envelope.error.issues) add(i.path.join(".") || "surface", i.message);
    return { ok: false, issues, stats };
  }
  const { data, icon, layout, root } = envelope.data;
  if (dataSize(data) > L.maxDataBytes) add("data", TOO_BIG);

  const ids = new Set<string>();
  const walk = (raw: unknown, path: string, depth: number, inFields: boolean) => {
    if (issues.length >= L.maxIssues) return;
    if (!isRecord(raw)) {
      add(path, "A unit is an object like { type: 'text', text: 'Hello' }.");
      return;
    }
    stats.units += 1;
    stats.depth = Math.max(stats.depth, depth);
    if (stats.units === L.maxUnits + 1)
      add(path, `A surface has at most ${L.maxUnits} units. Show less, or page the data.`);
    if (depth === L.maxDepth + 1) add(path, `Units nest at most ${L.maxDepth} deep. Flatten the layout.`);
    if (stats.units > L.maxUnits || depth > L.maxDepth) return;

    const type = raw.type;
    if (typeof type !== "string" || !(UNIT_TYPES as readonly string[]).includes(type)) {
      add(
        `${path}.type`,
        `${typeof type === "string" ? `"${type}" isn't a unit` : "A unit needs a type"}. Use one of: ${UNIT_TYPES.join(", ")}.`,
      );
      return;
    }
    const spec = UNIT_SPECS[type as UnitType];
    const unit = raw as Unit;

    if (unit.id !== undefined) {
      if (typeof unit.id !== "string" || !ID_PATTERN.test(unit.id)) {
        add(
          `${path}.id`,
          "An id uses lowercase letters, digits, - and _, starting with a letter (at most 64).",
        );
      } else if (ids.has(unit.id)) {
        add(`${path}.id`, `The id "${unit.id}" is used twice. Ids are unique in a surface.`);
      } else {
        ids.add(unit.id);
      }
    }

    // Bind first, then check the props the renderer will actually see.
    const missing: MissingBinding[] = [];
    const resolved = resolveBindings(propsOf(unit), data, missing) as Record<string, unknown>;
    for (const m of missing) {
      add(
        `${path}.${m.at}`,
        `$${m.path} points at nothing in data. Add it to data, or write $$ for a literal $.`,
      );
    }
    const missingAt = new Set(missing.map((m) => m.at));
    const parsed = spec.props.safeParse(resolved);
    if (!parsed.success) {
      for (const i of parsed.error.issues) {
        const where = i.path.join(".");
        // An unresolved binding already reported itself; its undefined value would only repeat it as "required".
        if (missingAt.has(where) || [...missingAt].some((m) => where.startsWith(`${m}.`))) continue;
        const prefix = where ? `${path}.${where}` : path;
        add(prefix, `${type}: ${i.message}`);
      }
    }

    if (type === "button" && resolved.submit === true && !inFields) {
      add(path, "A submit button goes inside a fields unit, which holds the inputs it reports.");
    }

    if (spec.childCount && (unit.children === undefined || Array.isArray(unit.children))) {
      const count = unit.children?.length ?? 0;
      const { min, max } = spec.childCount;
      if (count < min || count > max) {
        add(
          `${path}.children`,
          `The ${type} layout needs ${min === max ? min : `${min} to ${max}`} children.`,
        );
      }
    }

    if (unit.children !== undefined) {
      if (!Array.isArray(unit.children)) {
        add(`${path}.children`, "children is a list of units.");
        return;
      }
      if (!spec.children) {
        add(`${path}.children`, `A ${type} has no children.`);
        return;
      }
      if (unit.children.length > L.maxChildren) {
        add(`${path}.children`, `A unit has at most ${L.maxChildren} children. Group them.`);
        return;
      }
      const allowed = spec.children;
      unit.children.forEach((child, index) => {
        const childPath = `${path}.children.${index}`;
        const childType = isRecord(child) && typeof child.type === "string" ? child.type : undefined;
        if (
          allowed !== "any" &&
          childType &&
          (UNIT_TYPES as readonly string[]).includes(childType) &&
          !allowed.includes(childType as UnitType)
        ) {
          add(childPath, `A ${type} only holds ${allowed.join(", ")} units, not ${childType}.`);
          return;
        }
        if (type === "card" && childType === "card") {
          add(childPath, "A card inside a card is not allowed. Use a section or a divider.");
          return;
        }
        walk(child, childPath, depth + 1, inFields || type === "fields");
      });
    }
  };
  walk(root, "root", 1, false);

  if (issues.length > 0) return { ok: false, issues, stats };
  const surface: Surface = {
    version: 1,
    ...(layout ? { layout } : {}),
    ...(icon ? { icon } : {}),
    root: root as unknown as Unit,
    ...(data ? { data } : {}),
  };
  return { ok: true, surface, stats };
}

/** The sentence an agent gets back when its surface is refused. */
export function describeIssues(issues: readonly SurfaceIssue[]): string {
  const lines = issues.map((i) => `- ${i.path}: ${i.message}`);
  return `The surface isn't valid, so nothing was shown. Fix these and call ui.show again:\n${lines.join("\n")}`;
}

/** Every unit in the tree, depth first. */
export function* eachUnit(root: Unit): Generator<Unit> {
  yield root;
  for (const child of root.children ?? []) yield* eachUnit(child);
}
