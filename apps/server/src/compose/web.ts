import type { ServerConfig } from "@turnpanel/config";
import type { AccountConnection } from "../account/account-connection.js";
import type { AddonClient } from "../addon/client.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";
import { createWeb, registerWebTools } from "../web/index.js";

/** web.search and web.fetch (web.md). TurnPanel's own search goes through the add-on with the account connection's token. */
export function composeWeb(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  cluster: Database;
  account: AccountConnection;
  addon: AddonClient;
  spaceDb(spaceId: string): Database;
  spaceSecrets: SpaceSecrets;
  workspaceSecrets: WorkspaceSecrets;
}): void {
  const web = createWeb({
    config: () => o.config,
    account: { webSearch: () => o.account.webSearch(), deviceToken: () => o.account.deviceToken() },
    addon: o.addon,
    settings: {
      cluster: o.cluster,
      spaceDb: o.spaceDb,
      spaceSecrets: o.spaceSecrets,
      workspaceSecrets: o.workspaceSecrets,
    },
  });
  registerWebTools(o.registry, web);
}
