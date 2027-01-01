import { ApiError, modelTools, type Principal } from "@turnpanel/api";
import type { z } from "zod";
import type { ToolRegistry } from "../registry/registry.js";
import type { Catalogue } from "./catalogue.js";
import type { DownloadService } from "./downloads.js";
import type { HardwareService } from "./hardware.js";
import type { ModelManager } from "./manager.js";
import { hostReserveBytes, modelBudgetBytes } from "./planner.js";
import type { ProviderService } from "./providers.js";
import type { ModelsService } from "./service.js";
import type { ModelStore } from "./store.js";

type ResourceNode = z.infer<typeof modelTools.resourcesGet.output>["nodes"][number];

/** What the space runtime reports for each space on this node (space-runtime.md §7). */
export interface SpaceUsageRow {
  spaceId: string;
  reservedMemoryMiB: number;
  usedMemoryMiB?: number;
  cpuPercent?: number;
  diskUsedGiB?: number;
}

export interface ModelToolsDeps {
  service: ModelsService;
  manager: ModelManager;
  downloads: DownloadService;
  catalogue: Catalogue;
  providers: ProviderService;
  store: ModelStore;
  hardware: HardwareService;
  /** Spaces on this node and what they reserve and use. */
  spaceUsage(): SpaceUsageRow[];
  /** Whether a person administers the organization, for every space's model usage. */
  isWorkspaceAdmin?(personId: string): boolean;
  /** Whether a person may look at a space's models (membership). Absent means credential coverage is enough. */
  mayAccessSpace?(personId: string, spaceId: string): boolean;
  /** What other nodes report for the Resources page, and benchmarks on other nodes. */
  cluster?: {
    resources?(nodeId: string): Promise<ResourceNode | undefined>;
    benchmark?(
      nodeId: string,
      modelIds?: string[],
    ): Promise<{ measuredAt: string; memoryBandwidthGBps?: number; models: number }>;
  };
}

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

/** The space a models.list call is about: the one asked for, else the one a job or run token belongs to. */
function spaceFor(p: Principal, asked: string | undefined, deps: ModelToolsDeps): string | undefined {
  const implied =
    (p.caller === "job" || p.caller === "run") && Array.isArray(p.spaces) && p.spaces.length === 1
      ? p.spaces[0]
      : undefined;
  const space = asked ?? implied;
  if (!space) return undefined;
  if (p.spaces !== "all" && !p.spaces.includes(space)) {
    throw new ApiError("forbidden", "This credential doesn't cover that space.");
  }
  if (p.personId && deps.mayAccessSpace && !deps.mayAccessSpace(p.personId, space)) {
    throw new ApiError("not_found", "That space doesn't exist, or you aren't a member of it.");
  }
  return space;
}

export function registerModelTools(registry: ToolRegistry, deps: ModelToolsDeps): void {
  const { service } = deps;

  registry.implement(modelTools.modelsList, (input, ctx) =>
    service.list({
      spaceId: spaceFor(ctx.principal, input.spaceId, deps),
      kind: input.kind,
      capabilities: input.capabilities,
      minContext: input.minContext,
      fitsOnly: input.fitsOnly,
    }),
  );

  registry.implement(modelTools.providersList, async () => ({
    items: await deps.providers.list(),
    presets: deps.providers.presets(),
  }));

  registry.implement(modelTools.providersSet, (input, ctx) =>
    deps.providers.set(input, personOf(ctx.principal)),
  );

  registry.implement(modelTools.providersRemove, async (input) => {
    await deps.providers.remove(input.name, input.spaceId);
    return { ok: true as const };
  });

  registry.implement(modelTools.providersDiscover, async (input) => ({
    models: await deps.providers.discover(input),
  }));

  registry.implement(modelTools.providersTest, (input) => deps.providers.test(input));

  registry.implement(modelTools.providersUsage, async (input, ctx) => {
    // A space's members see that space's use; the whole organization's is for its admins.
    const spaceId = input.spaceId ? spaceFor(ctx.principal, input.spaceId, deps) : undefined;
    const personId = ctx.principal.personId;
    if (!spaceId && !(personId && deps.isWorkspaceAdmin?.(personId))) {
      throw new ApiError(
        "forbidden",
        "Only an organization admin can see every space's model usage. Pass a spaceId.",
      );
    }
    const since = new Date(Date.now() - (input.days - 1) * 86_400_000).toISOString().slice(0, 10);
    const rows = deps.store.providerUsage(since, spaceId);
    return {
      since,
      items: rows.map((r) => {
        // The price as the space sees the model now: its own provider of that id, else the organization's.
        const price = deps.providers
          .forSpace(r.spaceId)
          .find((p) => p.name === r.provider)
          ?.models.find((m) => `${r.provider}/${m.id}` === r.model)?.price;
        return {
          ...r,
          ...(price
            ? {
                costUsd:
                  Math.round(
                    r.promptTokens * price.inputPerMillion + r.completionTokens * price.outputPerMillion,
                  ) / 1_000_000,
              }
            : {}),
        };
      }),
    };
  });

  registry.implement(modelTools.resourcesGet, async () => {
    const nodes: ResourceNode[] = [];
    for (const n of service.nodes()) {
      if (n.id === service.nodeId) nodes.push(await localResources(n.name, deps));
      else {
        const remote = n.online ? await deps.cluster?.resources?.(n.id) : undefined;
        nodes.push(remote ?? emptyResources(n.id, n.name, n.online));
      }
    }
    return { nodes };
  });
}

async function localResources(name: string, deps: ModelToolsDeps): Promise<ResourceNode> {
  const hw = await deps.hardware.info();
  const planner = deps.manager.planner();
  const spaces = deps.spaceUsage();
  const loaded = deps.manager.loadedModels();
  const loadedBytes = deps.manager.loadedBytes();
  const budget = modelBudgetBytes(planner);
  const bench = deps.hardware.lastBenchmark();
  return {
    nodeId: deps.manager.nodeId,
    name,
    online: true,
    cpu: { model: hw.cpu.model, cores: hw.cpu.cores, loadPercent: deps.hardware.cpu.sample() },
    gpu: hw.gpu,
    memory: {
      totalBytes: planner.physicalBytes,
      freeBytes: Math.max(0, budget - loadedBytes),
      hostReserveBytes: hostReserveBytes(planner.physicalBytes),
      vmReservedBytes: planner.vmReservedBytes,
      modelsLoadedBytes: loadedBytes,
      // Tight: after VMs and loaded models, under a tenth of physical memory is left.
      tight: budget - loadedBytes < planner.physicalBytes * 0.1,
    },
    spaces,
    loadedModels: loaded.map((m) => ({
      id: `local/${m.name}`,
      bytes: m.footprint,
      keepLoaded: m.keepLoaded,
      lastUsedAt: new Date(m.lastUsed).toISOString(),
    })),
    ...(bench ? { benchmark: bench } : {}),
  };
}

function emptyResources(nodeId: string, name: string, online: boolean): ResourceNode {
  return {
    nodeId,
    name,
    online,
    cpu: { model: "unknown", cores: 0 },
    gpu: [],
    memory: {
      totalBytes: 0,
      freeBytes: 0,
      hostReserveBytes: 0,
      vmReservedBytes: 0,
      modelsLoadedBytes: 0,
      tight: false,
    },
    spaces: [],
    loadedModels: [],
  };
}
