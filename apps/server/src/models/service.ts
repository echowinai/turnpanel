import { ApiError, type modelTools } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { Hub } from "../stream/hub.js";
import type { Catalogue, CatalogueModel } from "./catalogue.js";
import type { DownloadService } from "./downloads.js";
import type { HardwareService } from "./hardware.js";
import type { HostedModels } from "./hosted.js";
import type { ModelManager } from "./manager.js";
import { footprintBytes } from "./planner.js";
import type { ProviderService } from "./providers.js";
import type { ModelStore } from "./store.js";
import type { ModelRow, ModelsEvent, RunState } from "./types.js";

type ModelEntry = modelTools.ModelEntry;

/** One node as the model layer sees it. The cluster module supplies the others; this node is always known. */
export interface ClusterNode {
  id: string;
  name: string;
  online: boolean;
  /** Memory a model could use there, and its measured bandwidth, for choosing where a model goes. */
  budgetBytes?: number;
  bandwidthGBps?: number;
}

/**
 * What other nodes provide (cluster.md §3 and §5). Without it the model layer runs as a one-node cluster.
 * Requests for a model on another node are forwarded over the node link; moves copy the files and verify them.
 */
export interface ClusterModels {
  nodes(): ClusterNode[];
  /** The live load state of a model on another node. */
  state(nodeId: string, modelRowId: string): { state: RunState; position?: number } | undefined;
  forward(
    nodeId: string,
    request: {
      path: "/v1/chat/completions" | "/v1/embeddings";
      body: string;
      modelName: string;
      spaceId: string;
    },
  ): Promise<Response>;
  /** Copies the model to `toNodeId`, checks it, then removes it from its node. */
  move(row: ModelRow, toNodeId: string): Promise<void>;
  /** Starts a download on another node. */
  download(
    nodeId: string,
    input: {
      repo: string;
      files: string[];
      mmproj?: string;
      embedding: boolean;
      keepLoaded: boolean;
      by: string;
    },
  ): Promise<{ modelId: string; name: string }>;
}

export interface ModelsServiceDeps {
  store: ModelStore;
  manager: ModelManager;
  downloads: DownloadService;
  catalogue: Catalogue;
  providers: ProviderService;
  hosted: HostedModels;
  hardware: HardwareService;
  hub: Hub;
  config: () => ServerConfig;
  nodeId: string;
  nodeName: string;
  cluster?: ClusterModels;
  /** The space's fallback model (data-schemas.md §3, `space_settings`), used when a model's node is offline. */
  spaceFallbackModel?(spaceId: string): string | undefined;
}

export type Route =
  | { kind: "local"; row: ModelRow; stableId: string }
  | { kind: "remote"; row: ModelRow; nodeId: string; stableId: string }
  | { kind: "provider"; stableId: string }
  | { kind: "hosted"; stableId: string; hostedId: string };

export interface ListOptions {
  spaceId?: string;
  kind?: "local" | "provider" | "hosted";
  capabilities?: ("vision" | "tools" | "reasoning")[];
  minContext?: number;
  fitsOnly?: boolean;
  /** The cluster endpoint lists embedding models too; the picker never does. */
  includeEmbedding?: boolean;
}

export const localId = (name: string) => `local/${name}`;

/** The model layer's one facade for the tools, the cluster endpoint and the picker. */
export class ModelsService {
  private readonly progress = new Map<string, number>();

  constructor(private readonly d: ModelsServiceDeps) {
    d.hub.subscribe("models", (event) => {
      const e = event as ModelsEvent;
      if (e.type === "download.progress" && e.totalBytes > 0)
        this.progress.set(e.modelId, e.receivedBytes / e.totalBytes);
    });
  }

  get nodeId(): string {
    return this.d.nodeId;
  }

  nodes(): ClusterNode[] {
    const bench = this.d.hardware.lastBenchmark();
    const local: ClusterNode = {
      id: this.d.nodeId,
      name: this.d.nodeName,
      online: true,
      budgetBytes: Math.max(
        0,
        this.d.manager.planner().physicalBytes - this.d.manager.planner().vmReservedBytes,
      ),
      bandwidthGBps: bench?.memoryBandwidthGBps,
    };
    return [local, ...(this.d.cluster?.nodes() ?? []).filter((n) => n.id !== this.d.nodeId)];
  }

  private nodeOf(id: string): ClusterNode | undefined {
    return this.nodes().find((n) => n.id === id);
  }

  private liveState(row: ModelRow): { state: RunState; position?: number } {
    if (row.nodeId === this.d.nodeId) return this.d.manager.state(row.id);
    return this.d.cluster?.state(row.nodeId, row.id) ?? { state: "unloaded" };
  }

  // The picker

  async list(
    opts: ListOptions = {},
  ): Promise<{ items: ModelEntry[]; hostedModels: { available: boolean; reason?: string } }> {
    const items: ModelEntry[] = [];
    const rows = this.d.store
      .listModels()
      .filter((r) => opts.includeEmbedding && r.capabilities.embedding === true);
    const bench = this.d.hardware.lastBenchmark();
    const byName = new Map<string, ModelRow[]>();
    for (const r of rows) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);

    for (const [name, group] of byName) {
      const ready = group.filter((r) => r.state === "ready");
      // This node first, then any node that is up, then whichever is left (so offline models still show).
      const rank = (r: ModelRow) => (r.nodeId === this.d.nodeId ? 0 : this.nodeOf(r.nodeId)?.online ? 1 : 2);
      const primary = [...(ready.length > 0 ? ready : group)].sort(
        (a, b) => rank(a) - rank(b),
      )[0] as ModelRow;
      const node = this.nodeOf(primary.nodeId);
      let state: ModelEntry["state"];
      let progress: number | undefined;
      let reason: string | undefined;
      if (primary.state === "downloading") {
        state = "downloading";
        progress = this.progress.get(primary.id) ?? 0;
      } else if (primary.state === "failed") {
        state = "download_failed";
        reason = "The download didn't finish. Download it again to continue where it stopped.";
      } else if (node && !node.online) {
        state = "node_offline";
        reason = `${node.name} is offline.`;
      } else {
        const live = this.liveState(primary);
        state =
          live.state === "loaded"
            ? "loaded"
            : live.state === "loading"
              ? "loading"
              : live.state === "queued"
                ? "queued"
                : "on_disk";
      }
      const fit =
        primary.state === "ready" && primary.nodeId === this.d.nodeId
          ? this.d.manager.fit(primary)
          : undefined;
      items.push({
        id: localId(name),
        name,
        kind: "local",
        nodeId: primary.nodeId,
        nodeName: node?.name,
        alsoOn: group.filter((r) => r.id !== primary.id).map((r) => this.nodeOf(r.nodeId)?.name ?? r.nodeId),
        state,
        progress,
        reason,
        bytes: primary.bytes,
        contextLength: primary.contextLength || undefined,
        quantisation: primary.details.quantisation,
        capabilities: {
          vision: primary.capabilities.vision,
          tools: primary.capabilities.tools,
          reasoning: primary.capabilities.reasoning,
        },
        keepLoaded: primary.keepLoaded,
        fit,
        tokensPerSecond:
          primary.nodeId === this.d.nodeId ? bench?.models[name]?.generationTokensPerSecond : undefined,
        rowId: primary.id,
      });
    }

    for (const p of this.d.providers.forSpace(opts.spaceId)) {
      for (const m of p.models) {
        items.push({
          id: `${p.name}/${m.id}`,
          name: m.name ?? m.id,
          kind: "provider",
          provider: p.name,
          providerLabel: p.label ?? p.name,
          alsoOn: [],
          state: "available",
          contextLength: m.contextLength,
          maxOutputTokens: m.maxOutputTokens,
          capabilities: { vision: m.vision, tools: m.tools, reasoning: m.reasoning },
          ...(m.price ? { price: m.price } : {}),
        });
      }
    }

    let hostedStatus: { available: boolean; reason?: string } = await this.d.hosted.status();
    if (hostedStatus.available) {
      const may = await this.d.hosted.mayUse(opts.spaceId);
      if (!may.ok)
        hostedStatus = { available: false, reason: opts.spaceId ? "space_not_allowed" : "no_space" };
      else {
        for (const m of await this.d.hosted.list().catch(() => [])) {
          items.push({
            id: `hosted/${m.id}`,
            name: m.name,
            kind: "hosted",
            alsoOn: [],
            state: "available",
            contextLength: m.contextLength,
            capabilities: m.capabilities,
          });
        }
      }
    }

    const wantCaps = opts.capabilities ?? [];
    const filtered = items.filter(
      (m) =>
        (!opts.kind || m.kind === opts.kind) &&
        wantCaps.every((c) => m.capabilities[c]) &&
        (opts.minContext === undefined || (m.contextLength ?? 0) >= opts.minContext) &&
        (!opts.fitsOnly || m.fit?.verdict !== "too_big"),
    );
    return { items: filtered, hostedModels: hostedStatus };
  }

  // Routing

  /**
   * Finds where a stable id runs. When a local model's node is offline: the same model on another node,
   * else the space's fallback model, else an error naming the node (models.md §5).
   */
  resolve(stableId: string, spaceId: string | undefined, depth = 0): Route {
    if (stableId.startsWith("hosted/"))
      return { kind: "hosted", stableId, hostedId: stableId.slice("hosted/".length) };
    if (!stableId.startsWith("local/")) {
      if (!stableId.includes("/")) {
        throw new ApiError(
          "not_found",
          `There is no model called ${stableId}. Model ids look like local/<name>, hosted/<id> or <provider>/<model>; list models to see them.`,
        );
      }
      return { kind: "provider", stableId };
    }
    const name = stableId.slice("local/".length);
    const rows = this.d.store
      .listModels()
      .filter((r) => r.name === name && r.state === "ready" && r.capabilities.embedding === true);
    if (rows.length === 0) {
      throw new ApiError(
        "not_found",
        `There is no local model called ${name}. List models to see what's installed, or download it first.`,
      );
    }
    const online = rows.filter((r) => this.nodeOf(r.nodeId)?.online);
    const chosen = online.find((r) => r.nodeId === this.d.nodeId) ?? online[0];
    if (chosen) {
      return chosen.nodeId === this.d.nodeId
        ? { kind: "local", row: chosen, stableId }
        : { kind: "remote", row: chosen, nodeId: chosen.nodeId, stableId };
    }
    const fallback = spaceId && depth === 0 ? this.d.spaceFallbackModel?.(spaceId) : undefined;
    if (fallback && fallback !== stableId) return this.resolve(fallback, spaceId, depth + 1);
    const nodeNames = rows.map((r) => this.nodeOf(r.nodeId)?.name ?? r.nodeId).join(", ");
    throw new ApiError(
      "space_offline",
      `${name} is on ${nodeNames}, which is offline, and no other node or fallback model can take over. Bring the node back, or choose another model.`,
    );
  }

  // Tool operations

  /** Where a new model should go: the node with the most room that is best at running it, from the benchmark. */
  chooseNode(bytes: number, contextLength: number, requested?: string): ClusterNode {
    const nodes = this.nodes().filter((n) => n.online);
    if (requested) {
      const n = this.nodes().find((x) => x.id === requested);
      if (!n)
        throw new ApiError("not_found", "There is no such node. List nodes to see what's in the cluster.");
      if (!n.online)
        throw new ApiError(
          "space_offline",
          `${n.name} is offline. Choose another node, or wait for it to come back.`,
        );
      return n;
    }
    const need = footprintBytes({ bytes, contextLength });
    const capable = nodes.filter((n) => n.budgetBytes === undefined || n.budgetBytes >= need);
    const pool = capable.length > 0 ? capable : nodes;
    return [...pool].sort(
      (a, b) =>
        (b.bandwidthGBps ?? 0) - (a.bandwidthGBps ?? 0) || (b.budgetBytes ?? 0) - (a.budgetBytes ?? 0),
    )[0] as ClusterNode;
  }

  /** The repository's models with the fit on a node, for the download dialog. */
  async catalogueModels(
    repo: string,
    nodeId?: string,
  ): Promise<(CatalogueModel & { fit?: ModelEntry["fit"] })[]> {
    const models = await this.d.catalogue.models(repo);
    const node = (nodeId ? this.nodeOf(nodeId) : undefined) ?? this.nodeOf(this.d.nodeId);
    return models.map((m) =>
      node && node.id === this.d.nodeId
        ? { ...m, fit: this.d.manager.fitFor({ name: m.name, bytes: m.bytes, contextLength: 0 }) }
        : m,
    );
  }

  async download(
    input: {
      repo: string;
      files: string[];
      mmproj?: string;
      nodeId?: string;
      embedding: boolean;
      keepLoaded: boolean;
    },
    by: string,
  ): Promise<{ modelId: string; nodeId: string; name: string }> {
    if (!input.embedding)
      throw new ApiError("invalid_input", "Bundled inference is reserved for memory embeddings.");
    const listing = await this.d.catalogue.models(input.repo);
    const wanted = new Set(input.files);
    const model = listing.find(
      (m) => m.files.length === wanted.size && m.files.every((f) => wanted.has(f.path)),
    );
    const node = this.chooseNode(model?.bytes ?? 0, 0, input.nodeId);
    if (node.id !== this.d.nodeId) {
      if (!this.d.cluster) throw new ApiError("unavailable", `${node.name} can't be reached from here yet.`);
      const r = await this.d.cluster.download(node.id, { ...input, by });
      return { ...r, nodeId: node.id };
    }
    const row = await this.d.downloads.start({ ...input, by });
    return { modelId: row.id, nodeId: row.nodeId, name: row.name };
  }

  async place(modelId: string, nodeId: string): Promise<{ modelId: string; nodeId: string }> {
    const row = this.mustModel(modelId);
    const target = this.nodeOf(nodeId);
    if (!target)
      throw new ApiError("not_found", "There is no such node. List nodes to see what's in the cluster.");
    if (row.nodeId === nodeId) return { modelId, nodeId };
    if (row.state !== "ready")
      throw new ApiError("conflict", `${row.name} isn't finished downloading, so it can't move yet.`);
    if (!target.online)
      throw new ApiError("space_offline", `${target.name} is offline. Choose another node or wait for it.`);
    if (!this.d.cluster) {
      throw new ApiError(
        "unavailable",
        `Moving ${row.name} to ${target.name} needs the node link, which isn't connected.`,
      );
    }
    if (row.nodeId === this.d.nodeId) await this.d.manager.unload(row.id);
    await this.d.cluster.move(row, nodeId);
    this.d.store.updateModel(row.id, { nodeId });
    this.d.hub.publish("models", { type: "model.changed", modelId } satisfies ModelsEvent);
    await this.d.manager.sync();
    return { modelId, nodeId };
  }

  async setKeepLoaded(
    modelId: string,
    keepLoaded: boolean,
  ): Promise<{ modelId: string; keepLoaded: boolean; warning?: string }> {
    const row = this.mustModel(modelId);
    if (row.state !== "ready")
      throw new ApiError("conflict", `${row.name} isn't ready yet. Pin it once it has finished downloading.`);
    let warning: string | undefined;
    if (keepLoaded && row.nodeId === this.d.nodeId) {
      const check = this.d.manager.pinCheck(row);
      if (!check.ok)
        throw new ApiError(
          "quota_exceeded",
          check.message ?? `${row.name} doesn't fit beside the models already pinned.`,
        );
      const fit = this.d.manager.fit(row);
      if (fit.verdict === "tight") warning = fit.message;
    }
    this.d.store.updateModel(row.id, { keepLoaded });
    this.d.hub.publish("models", { type: "model.changed", modelId } satisfies ModelsEvent);
    if (keepLoaded && row.nodeId === this.d.nodeId) void this.d.manager.maintain();
    return { modelId, keepLoaded, ...(warning ? { warning } : {}) };
  }

  async remove(modelId: string): Promise<ModelRow> {
    const row = this.mustModel(modelId);
    if (row.nodeId !== this.d.nodeId) {
      throw new ApiError(
        "unavailable",
        `${row.name} is on another node. Remove it from there, or move it here first.`,
      );
    }
    if (row.capabilities.embedding) {
      throw new ApiError(
        "conflict",
        `${row.name} is the memory embedding model. Memory search needs one on every node, so it can't be removed.`,
      );
    }
    await this.d.manager.forget(row.id);
    return this.d.downloads.remove(row.id);
  }

  /** Ejects a loaded model from memory, keeping its files (models.unload). */
  async unload(modelId: string): Promise<ModelRow> {
    const row = this.mustModel(modelId);
    if (row.nodeId !== this.d.nodeId) {
      throw new ApiError("unavailable", `${row.name} is loaded on another node. Eject it from there.`);
    }
    if (row.keepLoaded) {
      throw new ApiError(
        "conflict",
        `${row.name} is kept loaded, so it would load again at once. Turn off Keep loaded first.`,
      );
    }
    await this.d.manager.unload(row.id);
    return row;
  }

  /** Starts loading a local model and returns its state without waiting (the picker's pre-warm). */
  async warm(
    stableId: string,
    spaceId: string | undefined,
  ): Promise<"available" | "loaded" | "loading" | "queued" | "on_disk"> {
    const route = this.resolve(stableId, spaceId);
    if (route.kind !== "local") return "available";
    const loading = this.d.manager
      .acquire(route.row, { spaceId: spaceId ?? "system" })
      .then((release) => release());
    loading.catch(() => {});
    // Give the manager a moment to report queued or loaded, so the caller sees something true.
    await Promise.race([loading, new Promise((r) => setTimeout(r, 20))]).catch(() => {});
    const s = this.d.manager.state(route.row.id).state;
    return s === "failed" || s === "unloaded" ? "on_disk" : s;
  }

  /**
   * Loads a local model for a job that just chose it and reports each step (queued with a place in line,
   * loading, loaded), so the job can show `model.loading`. Resolves when it is loaded or can't be; never throws.
   * Models that aren't local need no loading.
   */
  async prewarm(
    stableId: string,
    spaceId: string,
    onProgress: (e: {
      model: string;
      node: string;
      progress?: number;
      queuePosition?: number;
      state: "queued" | "loading" | "loaded";
    }) => void,
  ): Promise<void> {
    try {
      const route = this.resolve(stableId, spaceId);
      if (route.kind !== "local") return;
      const release = await this.d.manager.acquire(route.row, {
        spaceId,
        onProgress: (p) =>
          onProgress({
            model: stableId,
            node: this.d.nodeName,
            state: p.state,
            ...(p.position !== undefined ? { queuePosition: p.position } : {}),
            ...(p.state === "loaded" ? { progress: 1 } : {}),
          }),
      });
      release();
    } catch {
      // The job's next turn reports why a model can't load; the pre-warm is only a head start.
    }
  }

  /** The memory embedding model on this node, if one has been added. */
  embeddingModel(): ModelRow | undefined {
    return this.d.store
      .listModels()
      .find((r) => r.nodeId === this.d.nodeId && r.state === "ready" && r.capabilities.embedding === true);
  }

  mustModel(modelId: string): ModelRow {
    const row = this.d.store.getModel(modelId);
    if (!row) throw new ApiError("not_found", "There is no such model. List models to see what's available.");
    return row;
  }
}
