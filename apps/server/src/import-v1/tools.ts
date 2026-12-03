import * as importTools from "@turnpanel/api/tools/import";
import type { ToolRegistry } from "../registry/registry.js";
import type { V1Importer } from "./importer.js";

export interface ImportToolsDeps {
  importer: V1Importer;
}

/** import.detect, import.start, import.status and import.report: workspace admins in a session (the broker decides). */
export function registerImportTools(registry: ToolRegistry, deps: ImportToolsDeps): void {
  const { importer } = deps;
  registry.implement(importTools.importDetect, (input) => importer.detect(input));
  registry.implement(importTools.importStart, (input) => importer.start(input));
  registry.implement(importTools.importStatus, () => importer.status());
  registry.implement(importTools.importReport, () => importer.report());
}
