import type { SpaceRuntime } from "../runtime/types.js";
import type { SpaceManager } from "../spaces/space-manager.js";
import type { SpaceStore } from "../spaces/space-store.js";

/** Confirm the guest, not only its record: the old VM may have survived an interrupted server update. */
export async function applySpaceImage(
  d: {
    store: Pick<SpaceStore, "require">;
    manager: Pick<SpaceManager, "updateImage" | "bringUp" | "restart">;
    runtime: Pick<SpaceRuntime, "status" | "agent"> | undefined;
  },
  id: string,
  version: string,
): Promise<void> {
  if (!d.runtime) throw new Error("The space runtime is unavailable.");
  const result = await d.manager.updateImage(d.store.require(id), version);
  if (result.rolledBack) throw new Error(`The new image failed to boot; restored ${result.imageVersion}.`);
  if (d.runtime.status(id) !== "running") await d.manager.bringUp(d.store.require(id));
  if ((await d.runtime.agent(id).hello()).imageVersion !== version)
    await d.manager.restart(d.store.require(id), "image_update");
  const hello = await d.runtime.agent(id).hello();
  if (hello.imageVersion !== version || d.runtime.status(id) !== "running")
    throw new Error(`The guest reports image ${hello.imageVersion}, expected ${version}.`);
}
