import { HARNESS_CATALOGUE } from "@turnpanel/api";
import { installedHarnesses } from "../harnesses/tools.js";
import type { Database } from "../storage/database.js";

/**
 * The `kinds` of `workspace.harnesses` (TELEMETRY.md): which harnesses are installed in any of these spaces.
 * Only catalogue ids are ever returned, in catalogue order, so nothing a person typed or named can be sent.
 * A built-in harness comes with TurnPanel, so it is always installed.
 */
export function installedHarnessKinds(spaces: Iterable<Database>): string[] {
  const installed = new Set<string>();
  for (const db of spaces) for (const id of installedHarnesses(db).keys()) installed.add(id);
  return HARNESS_CATALOGUE.filter((h) => h.install.kind === "builtin" || installed.has(h.id)).map(
    (h) => h.id,
  );
}
