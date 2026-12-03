import type { AnyTool } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import { EnterpriseRegistry, loadEnterpriseModules } from "../enterprise/registry.js";
import type { AuditRecorder, ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";

export interface EnterpriseParts {
  /** The tools the loaded modules add, to hand to the tool registry when it is built. */
  toolDefinitions(): AnyTool[];
  /** Binds the modules' handlers. Call once the tool registry exists. */
  implementTools(registry: ToolRegistry): void;
}

/**
 * Loads the Enterprise modules the configuration names, before the tool registry exists so their tools can be
 * in it, and applies their migrations to the directory (editions.md §3). A module that won't load stops startup.
 */
export async function composeEnterprise(o: {
  config: ServerConfig;
  serverVersion: string;
  audit: AuditRecorder;
  cluster: Database;
}): Promise<EnterpriseParts> {
  const registry = new EnterpriseRegistry({ serverVersion: o.serverVersion, audit: o.audit });
  await loadEnterpriseModules({ registry, names: o.config.values.modules ?? [] });
  registry.applyMigrations(o.cluster);
  return {
    toolDefinitions: () => registry.toolDefinitions(),
    implementTools: (r) => registry.implementTools(r),
  };
}
