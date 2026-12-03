import { ApiError, harnessSyncTools, type Principal } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { HarnessSync, SyncTarget } from "./harness-sync.js";

export interface HarnessSyncToolsDeps {
  sync: HarnessSync;
  /** What Import now reads for the caller: their home and their jobs' working folders. Undefined while the VM is down. */
  target(principal: Principal, spaceId: string): SyncTarget | undefined;
}

/** `harnesses.sync.get`, `.set` and `.run` (memory-and-skills.md section 10). */
export function registerHarnessSyncTools(registry: ToolRegistry, deps: HarnessSyncToolsDeps): void {
  registry.implement(harnessSyncTools.harnessSyncGet, (_input, ctx) => {
    const spaceId = ctx.spaceId as string;
    return {
      settings: deps.sync.settings(spaceId),
      locations: deps.sync.locations(),
      lastReport: deps.sync.lastReport(spaceId),
    };
  });

  registry.implement(harnessSyncTools.harnessSyncSet, (input, ctx) =>
    deps.sync.setSettings(ctx.spaceId as string, input),
  );

  registry.implement(harnessSyncTools.harnessSyncRun, async (_input, ctx) => {
    const spaceId = ctx.spaceId as string;
    if (!deps.sync.enabled(spaceId)) {
      throw new ApiError(
        "conflict",
        "Syncing from harnesses is off in this space. Turn on skills or memory, and at least one harness, first.",
      );
    }
    const target = deps.target(ctx.principal, spaceId);
    if (!target) {
      throw new ApiError(
        "space_offline",
        "Your harness folders are in the space's VM and it isn't running. Start the space and try again.",
      );
    }
    const personId = ctx.principal.personId;
    return deps.sync.run(spaceId, target, {
      trigger: "person",
      actor: personId ? { type: "person", id: personId } : { type: "system", id: "harness-sync" },
    });
  });
}
