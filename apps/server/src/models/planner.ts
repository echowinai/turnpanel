/**
 * The memory planner (models.md §3, space-runtime.md §4): what fits on a node, and what to unload to make room.
 * Pure arithmetic, so the rules are testable without an engine.
 */

const GiB = 1024 ** 3;

/** The host's own reserve: 4 GiB or 10% of physical memory, whichever is larger (space-runtime.md §4). */
export function hostReserveBytes(physicalBytes: number): number {
  return Math.max(4 * GiB, Math.ceil(physicalBytes * 0.1));
}

/** Context a model is loaded with unless an admin chooses otherwise; long enough for agent work, short enough to fit. */
export const DEFAULT_LOAD_CONTEXT = 16384;

/** Without the file's own metadata: key-value cache bytes per context token, per GB of weights (about 8B models at f16). */
const FALLBACK_KV_BYTES_PER_TOKEN_PER_GB = 27 * 1024;
/** Compute buffers and the engine's own overhead on top of weights and cache. */
const OVERHEAD = 1.08;

export interface FootprintInput {
  /** Size of the model files. */
  bytes: number;
  contextLength: number;
  kvBytesPerToken?: number;
  /** The context the engine will be started with, at most the model's own. */
  loadContext?: number;
}

/** Memory a loaded model holds: weights, the cache for the context it is loaded with, and overhead. */
export function footprintBytes(m: FootprintInput): number {
  const context = Math.min(
    m.contextLength > 0 ? m.contextLength : DEFAULT_LOAD_CONTEXT,
    m.loadContext ?? DEFAULT_LOAD_CONTEXT,
  );
  const perToken = m.kvBytesPerToken ?? (m.bytes / 1e9) * FALLBACK_KV_BYTES_PER_TOKEN_PER_GB;
  return Math.ceil((m.bytes + perToken * context) * OVERHEAD);
}

export interface PlannerNode {
  name: string;
  physicalBytes: number;
  vmReservedBytes: number;
}

export interface LoadedModel {
  id: string;
  name: string;
  footprint: number;
  keepLoaded: boolean;
  /** Milliseconds since epoch of the last request. */
  lastUsed: number;
  /** Requests in flight: such a model is never unloaded under them. */
  busy: number;
}

export interface WantedModel {
  id: string;
  name: string;
  footprint: number;
}

export type Plan =
  | { ok: true; evict: string[] }
  | {
      ok: false;
      /** `never_fits` will not change by waiting; `in_use` might, once running requests finish. */
      why: "never_fits" | "in_use";
      neededBytes: number;
      freeBytes: number;
      message: string;
      /** Models whose unloading would make it fit, when only `busy` ones stand in the way. */
      waitFor?: string[];
    };

/** Bytes of memory left for models: physical, less the host reserve, less what VMs reserve. */
export function modelBudgetBytes(node: PlannerNode): number {
  return Math.max(0, node.physicalBytes - hostReserveBytes(node.physicalBytes) - node.vmReservedBytes);
}

export function formatBytes(bytes: number): string {
  if (bytes >= GiB) return `${(Math.round((bytes / GiB) * 10) / 10).toString()} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/**
 * Decides whether `wanted` can be loaded beside `loaded`, unloading the least recently used unpinned,
 * idle models first. Never plans a load that doesn't fit: the caller turns a refusal into the job's error.
 */
export function planLoad(node: PlannerNode, loaded: readonly LoadedModel[], wanted: WantedModel): Plan {
  const budget = modelBudgetBytes(node);
  const used = loaded.reduce((sum, m) => sum + m.footprint, 0);
  if (used + wanted.footprint <= budget) return { ok: true, evict: [] };

  const lru = (a: LoadedModel, b: LoadedModel) => a.lastUsed - b.lastUsed;
  const evictable = loaded.filter((m) => !m.keepLoaded && m.busy === 0).sort(lru);
  const evict: string[] = [];
  let remaining = used;
  for (const m of evictable) {
    if (remaining + wanted.footprint <= budget) break;
    evict.push(m.id);
    remaining -= m.footprint;
  }
  if (remaining + wanted.footprint <= budget) return { ok: true, evict };

  // Would it fit if the running requests were done? Then waiting helps.
  const busyOnes = loaded.filter((m) => !m.keepLoaded && m.busy > 0);
  const pinned = loaded.filter((m) => m.keepLoaded).reduce((sum, m) => sum + m.footprint, 0);
  const free = Math.max(0, budget - remaining);
  const couldFree = Math.max(0, budget - pinned);
  const neededText = `${wanted.name} needs ${formatBytes(wanted.footprint)}; ${formatBytes(free)} is free on ${node.name}`;
  if (wanted.footprint <= couldFree && busyOnes.length > 0) {
    return {
      ok: false,
      why: "in_use",
      neededBytes: wanted.footprint,
      freeBytes: free,
      message: `${neededText} while other models are answering.`,
      waitFor: busyOnes.map((m) => m.id),
    };
  }
  const pinNote = pinned > 0 ? `, and ${formatBytes(pinned)} is held by models pinned to stay loaded` : "";
  return {
    ok: false,
    why: "never_fits",
    neededBytes: wanted.footprint,
    freeBytes: free,
    message: `${neededText}${pinNote}. Choose a smaller model or quantisation, unpin a model, or free memory by reducing space reservations.`,
  };
}

export interface Fit {
  verdict: "fits" | "tight" | "too_big";
  needBytes: number;
  availableBytes: number;
  message: string;
}

/**
 * The picker's fit estimate: the model against what the node could give it if nothing unpinned were loaded.
 * "Tight" means it fits but leaves under 15% of the model budget.
 */
export function estimateFit(
  node: PlannerNode,
  pinnedBytes: number,
  m: FootprintInput & { name: string },
): Fit {
  const need = footprintBytes(m);
  const available = Math.max(0, modelBudgetBytes(node) - pinnedBytes);
  if (need > available) {
    return {
      verdict: "too_big",
      needBytes: need,
      availableBytes: available,
      message: `${m.name} needs ${formatBytes(need)}; ${formatBytes(available)} is available on ${node.name}.`,
    };
  }
  const budget = modelBudgetBytes(node);
  const tight = budget - need < budget * 0.15;
  return {
    verdict: tight ? "tight" : "fits",
    needBytes: need,
    availableBytes: available,
    message: tight
      ? `${m.name} fits on ${node.name} but leaves little room (${formatBytes(need)} of ${formatBytes(available)}).`
      : `${m.name} fits on ${node.name} (${formatBytes(need)} of ${formatBytes(available)}).`,
  };
}
