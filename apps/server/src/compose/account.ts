import type { ServerConfig } from "@turnpanel/config";
import { AccountConnection, registerAccountTools } from "../account/index.js";
import type { AddonClient } from "../addon/client.js";
import { turnpanelOnly } from "../identity/sign-in-methods.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";

/** The optional TurnPanel account connection (config-and-air-gap.md §4) and its tools. */
export function composeAccount(o: {
  registry: ToolRegistry;
  cluster: Database;
  config: ServerConfig;
  workspaceSecrets: WorkspaceSecrets;
  /** The connection's calls go through the add-on (addon.md §4). */
  addon: AddonClient;
}): AccountConnection {
  const account = new AccountConnection({
    cluster: o.cluster,
    workspaceSecrets: o.workspaceSecrets,
    config: () => o.config,
    addon: o.addon,
  });
  registerAccountTools(o.registry, {
    account,
    // Sign in with TurnPanel needs the connection; when it is the only way in, an admin can't cut it from inside.
    disconnectRefusal: () =>
      turnpanelOnly(o.config.values)
        ? "This organization signs in only with TurnPanel, which needs this account connection, so disconnecting would lock everyone out. Add another way to sign in (sign_in_methods) first."
        : undefined,
  });
  return account;
}
