import type { Space, SpaceVmStatus } from "@turnpanel/api";

/** What the panel header says about the VM, or null when it is simply running. */
const STATUS_WORDS: Record<SpaceVmStatus, string | null> = {
  running: null,
  starting: "Starting",
  restarting: "Restarting to apply changes",
  stopping: "Stopping",
  stopped: "Stopped",
  crashed: "Stopped unexpectedly",
  unavailable: "Offline",
};

export const statusWord = (status: SpaceVmStatus): string | null => STATUS_WORDS[status];

/** Offline for the rail's dimming: the node can't be reached or the VM died. */
export const isOffline = (space: Pick<Space, "status">): boolean =>
  space.status === "unavailable" || space.status === "crashed";
