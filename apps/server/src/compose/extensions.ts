import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import { ExtensionCatalogue } from "../extensions/catalogue.js";
import { MarketplaceClient } from "../extensions/marketplace.js";
import { ExtensionService } from "../extensions/service.js";
import { registerExtensionTools } from "../extensions/tools.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { Layout } from "./layout.js";

/** Extensions and the marketplace (extensions.md). */
export function composeExtensions(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  dataDir: string;
  cluster: Database;
  layout: Layout;
  space(spaceId: string): { db: Database };
  /** The default marketplace is reached through the add-on (addon.md §8). */
  addon: AddonClient;
  /** The version of the tool registry packages are written against. */
  registryVersion: string;
}): void {
  const service = new ExtensionService({
    config: o.config,
    dataDir: o.dataDir,
    catalogue: new ExtensionCatalogue(o.cluster),
    marketplace: new MarketplaceClient(o.config, o.addon),
    space: (id) => ({ folder: o.layout.folder(id), db: o.space(id).db }),
    registryVersion: o.registryVersion,
  });
  registerExtensionTools(o.registry, { service });
}
