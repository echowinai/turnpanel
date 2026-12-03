import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** A skill TurnPanel ships. It is written into every space's `skills/` folder, where harnesses read it. */
export interface BuiltinSkill {
  name: string;
  files: Map<string, string>;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "builtin");
let cache: BuiltinSkill[] | undefined;

function readTree(dir: string, prefix = ""): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory())
      for (const [k, v] of readTree(join(dir, e.name), `${prefix}${e.name}/`)) out.set(k, v);
    else out.set(`${prefix}${e.name}`, readFileSync(join(dir, e.name), "utf8"));
  }
  return out;
}

/** The shipped skills, each a folder under `builtin/` (memory-and-skills.md §8). */
export function builtinSkills(): BuiltinSkill[] {
  // A build that skipped `scripts/copy-assets.mjs` has no folder; the space then just has no shipped skills.
  if (!existsSync(ROOT)) return [];
  cache ??= readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, files: readTree(join(ROOT, e.name)) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return cache;
}
