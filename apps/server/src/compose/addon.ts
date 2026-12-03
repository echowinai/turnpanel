import type { ServerConfig } from "@turnpanel/config";
import { AddonManager, type AddonManagerDeps } from "../addon/manager.js";

/** The TurnPanel add-on manager on this node (addon.md §2 and §3). Its client is what callers of TurnPanel's services use. */
export function composeAddon(o: {
  config: ServerConfig;
  dataDir: string;
  /** The environment the add-on starts with (PATH and the like), read by the caller through config. */
  env: Record<string, string>;
  log(line: string): void;
  /** Tests replace the network, the signing keys, the manifest address and process spawning. */
  overrides?: Pick<AddonManagerDeps, "fetch" | "spawn" | "manifestUrl" | "publicKeys" | "official">;
}): AddonManager {
  return new AddonManager({
    config: o.config,
    dataDir: o.dataDir,
    env: o.env,
    log: o.log,
    ...o.overrides,
  });
}
