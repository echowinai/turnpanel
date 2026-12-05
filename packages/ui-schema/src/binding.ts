/**
 * Bindings (surfaces.md §2): a string prop that starts with `$` reads a value from the surface's `data`.
 * `$rows.0.name` walks objects by key and arrays by index. A literal string that starts with `$` is written
 * with a second one, `$$5`. Resolution is shared by the validator and every renderer, so what validates is
 * what renders.
 */

export type BindingResult = { found: true; value: unknown } | { found: false };

const BINDING_PATH = /^\$([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)*)$/;

/**
 * The path of a binding string (`$rows.0.name`), or undefined when the string is a plain value
 * (including currency values like `$48` or an escaped `$$`).
 */
export function bindingPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("$") || value.startsWith("$$")) return undefined;
  const m = BINDING_PATH.exec(value);
  return m ? m[1] : undefined;
}

export function lookup(data: unknown, path: string): BindingResult {
  if (path === "") return { found: false };
  let current: unknown = data;
  for (const part of path.split(".")) {
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(part)) return { found: false };
      const index = Number(part);
      if (index >= current.length) return { found: false };
      current = current[index];
    } else if (current !== null && typeof current === "object") {
      if (!Object.hasOwn(current, part)) return { found: false };
      current = (current as Record<string, unknown>)[part];
    } else {
      return { found: false };
    }
  }
  return { found: true, value: current };
}

export interface MissingBinding {
  /** Where the binding is, as a dotted path inside the unit's props. */
  at: string;
  path: string;
}

/**
 * Replaces every binding in a value with what it points at. Unresolvable bindings are collected, not thrown,
 * and left as `undefined` so schema validation reports the more useful "bound path doesn't exist" first.
 */
export function resolveBindings(
  value: unknown,
  data: unknown,
  missing: MissingBinding[] = [],
  at = "",
): unknown {
  const path = bindingPath(value);
  if (path !== undefined) {
    const found = lookup(data, path);
    if (found.found) return found.value;
    missing.push({ at, path });
    return undefined;
  }
  if (typeof value === "string") return value.startsWith("$$") ? value.slice(1) : value;
  if (Array.isArray(value)) return value.map((v, i) => resolveBindings(v, data, missing, `${at}[${i}]`));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveBindings(v, data, missing, at ? `${at}.${k}` : k);
    }
    return out;
  }
  return value;
}
