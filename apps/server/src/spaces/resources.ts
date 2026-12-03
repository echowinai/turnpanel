import { ApiError, type SpaceResources, type spaceTools } from "@turnpanel/api";

type SpaceResourcePreset = spaceTools.SpaceResourcePreset;

/** What a node's machine has, for sizing spaces on it (space-runtime.md section 4). */
export interface NodeCapacity {
  cpus: number;
  memoryMiB: number;
  diskTotalGiB: number;
  diskFreeGiB: number;
}

/** What the person asked for: a preset, values in cores and GB, or the stored units. */
export interface ResourceChoice {
  preset?: SpaceResourcePreset;
  cpu?: number;
  memoryGb?: number;
  diskGb?: number;
  vcpus?: number;
  memoryMiB?: number;
  diskGiB?: number;
}

export const PRESET_LABELS: Record<SpaceResourcePreset, string> = {
  small: "Small",
  standard: "Standard",
  large: "Large",
};

/** The presets; Standard is the node's default for a new space (a container's is larger). */
export function presets(standard: SpaceResources): Record<SpaceResourcePreset, SpaceResources> {
  return {
    small: { vcpus: 1, memoryMiB: 1024, diskGiB: 10 },
    standard: { vcpus: standard.vcpus, memoryMiB: standard.memoryMiB, diskGiB: standard.diskGiB },
    large: { vcpus: 4, memoryMiB: 8192, diskGiB: 50 },
  };
}

/** Memory the host and TurnPanel keep: 4 GiB or 10%, whichever is larger. */
export function hostReserveMiB(memoryMiB: number): number {
  return Math.max(4096, Math.round(memoryMiB * 0.1));
}

/**
 * The most one space may have on a node. A VM holds its memory, so the host keeps its reserve; a container's memory
 * is only a ceiling the kernel reclaims under, so it may be capped at all of the machine's.
 */
export function limitsOf(
  host: NodeCapacity,
  sandbox: "vm" | "container" = "vm",
): { vcpus: number; memoryMiB: number; diskGiB: number } {
  const memory = sandbox === "container" ? host.memoryMiB : host.memoryMiB - hostReserveMiB(host.memoryMiB);
  return {
    vcpus: Math.max(1, Math.min(64, host.cpus)),
    // At least 1 GiB, so even a small machine can make the smallest space.
    memoryMiB: Math.max(1024, Math.floor(memory / 1024) * 1024),
    diskGiB: Math.max(1, Math.floor(host.diskTotalGiB)),
  };
}

/** Whether a space's CPU and memory are held to its size: always for a VM, unless turned off for a container. */
export const isCapped = (resources: SpaceResources): boolean => resources.capped !== false;

/**
 * The resources a choice comes to over `base` (the default for a new space, what it has for a resize): the preset
 * first, then any value given, the person's units (cores, GB) over the stored ones.
 */
export function resolveResources(
  base: SpaceResources,
  standard: SpaceResources,
  choice: ResourceChoice,
): SpaceResources {
  const out: SpaceResources = { ...base, ...(choice.preset ? presets(standard)[choice.preset] : {}) };
  const vcpus = choice.cpu ?? choice.vcpus;
  const memoryMiB = choice.memoryGb !== undefined ? choice.memoryGb * 1024 : choice.memoryMiB;
  const diskGiB = choice.diskGb ?? choice.diskGiB;
  if (vcpus !== undefined) out.vcpus = vcpus;
  if (memoryMiB !== undefined) out.memoryMiB = memoryMiB;
  if (diskGiB !== undefined) out.diskGiB = diskGiB;
  return out;
}

const gb = (mib: number) => `${Math.floor(mib / 1024)} GB`;

/**
 * Refuses a space larger than its node can hold, with the numbers: more vCPUs than cores, more memory than the node
 * can give one space, or a disk larger than the disk it sits on. What other spaces already have is not refused
 * here (the dialog warns of it): making a space never fails for its neighbours. An uncapped container's CPU and
 * memory are all of the node's, so only its disk is checked.
 */
export function checkResources(
  resources: SpaceResources,
  host: NodeCapacity,
  nodeName: string,
  sandbox: "vm" | "container" = "vm",
): void {
  const max = limitsOf(host, sandbox);
  const over: string[] = [];
  const capped = isCapped(resources);
  if (capped && resources.vcpus > max.vcpus)
    over.push(`${resources.vcpus} CPU is more than its ${max.vcpus} cores (pick ${max.vcpus} or fewer)`);
  if (capped && resources.memoryMiB > max.memoryMiB)
    over.push(
      sandbox === "container"
        ? `${gb(resources.memoryMiB)} of memory is more than its ${gb(max.memoryMiB)} (pick ${gb(max.memoryMiB)} or less, or leave the memory uncapped)`
        : `${gb(resources.memoryMiB)} of memory is more than it can give one space (it has ${gb(host.memoryMiB)} and keeps ${gb(hostReserveMiB(host.memoryMiB))} for itself, so pick ${gb(max.memoryMiB)} or less)`,
    );
  if (resources.diskGiB > max.diskGiB)
    over.push(`a ${resources.diskGiB} GB disk is larger than its ${max.diskGiB} GB disk`);
  if (over.length > 0)
    throw new ApiError("invalid_input", `${nodeName} can't give this space that: ${over.join("; ")}.`);
}
