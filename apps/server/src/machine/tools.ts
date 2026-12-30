import { settingsTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { BaseImages } from "./base-images.js";
import { type ProbeDeps, probeMachine } from "./probe.js";
import type { VitalsSampler } from "./vitals.js";

export interface MachineToolsDeps {
  containerNode?: string;
  probe: ProbeDeps;
  images: BaseImages;
  vitals: Pick<VitalsSampler, "read">;
  /** Why a download can't start now (air-gapped, no VMs on this node), or null. */
  downloadUnavailable(): string | null;
  /** Whoever runs this computer looks after the machine and its base image (`machine.get`'s `managed`). */
  managed?(): boolean;
  /** False when the deployment closes the host (`host_access`); absent is open. */
  hostAccess?(): boolean;
}

/** machine.get and baseImage.download: workspace admins, for the setup wizard and Workspace settings. machine.vitals: any signed-in person, for the right sidebar. */
export function registerMachineTools(registry: ToolRegistry, deps: MachineToolsDeps): void {
  registry.implement(settingsTools.machineGet, async () => ({
    ...(await probeMachine(deps.probe)),
    ...(deps.containerNode ? { containerNode: deps.containerNode } : {}),
    baseImage: {
      current: await deps.images.current(),
      kept: await deps.images.kept(),
      available: await deps.images.available(),
      downloadUnavailable: deps.downloadUnavailable(),
      download: deps.images.state(),
    },
    managed: deps.managed?.() ?? false,
    hostAccess: deps.hostAccess?.() ?? true,
  }));
  registry.implement(settingsTools.machineVitals, () => deps.vitals.read());
  registry.implement(settingsTools.baseImageDownload, (input) => deps.images.start(input.version));
}
