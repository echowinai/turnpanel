import { ApiError, settingsTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { ServerUpdates } from "./server-updates.js";

/** Settings > Updates for the server itself (distribution.md §4.2). */
export function registerServerUpdateTools(registry: ToolRegistry, updates: ServerUpdates): void {
  registry.implement(settingsTools.serverUpdateSpace, (input) => {
    if (!updates.combined)
      throw new ApiError("unavailable", "Combined updates are unavailable on this node.");
    return updates.combined.start(input.spaceId);
  });
  registry.implement(settingsTools.serverUpdateStatus, () => updates.status());
  registry.implement(settingsTools.serverCheckUpdate, () => updates.check());
  registry.implement(settingsTools.serverUpdate, (input) => updates.update(input.version));
}
