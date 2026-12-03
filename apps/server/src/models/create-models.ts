import { totalmem } from "node:os";
import { join } from "node:path";
import type { AuditRecordInput } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import type { AuditRecorder } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import { GatewayBackgroundModel, LocalEmbedder } from "./background.js";
import { Catalogue } from "./catalogue.js";
import { DownloadService } from "./downloads.js";
import type { ModelEndpointDeps } from "./endpoint.js";
import { type GatewayCaller, ModelGateway, type Usage } from "./gateway.js";
import { HardwareService } from "./hardware.js";
import { type AccountConnection, HostedModels } from "./hosted.js";
import { LlamaServerEngine } from "./llama-engine.js";
import { ModelManager } from "./manager.js";
import { createPiModels, type PiModelsOptions } from "./pi-models.js";
import { type ProviderSecretStore, ProviderService } from "./providers.js";
import { type ClusterModels, ModelsService } from "./service.js";
import { ModelStore } from "./store.js";
import type { ModelToolsDeps } from "./tools.js";
import type { LocalEngine, MemoryBudget } from "./types.js";

export interface CreateModelsOptions {
  /** The cluster directory database. */
  db: Database;
  hub: Hub;
  config: () => ServerConfig;
  /** The data folder; models live in `<data>/models`. */
  dataDir: string;
  nodeId: string;
  nodeName: string;
  /** The `llama-server` binary that ships in the artifact. */
  llamaServer: { binary: string; args?: string[]; env?: Record<string, string> };
  /** Replaces the llama.cpp engine (tests, or MLX later). */
  engine?: LocalEngine;
  /** Memory the space VMs reserve on this node, from the runtime. Physical memory is read from the OS. */
  vmReservedBytes(): number;
  physicalBytes?: () => number;
  secrets: ProviderSecretStore;
  account: AccountConnection;
  /** TurnPanel-hosted models go through the add-on (addon.md §5). */
  addon: AddonClient;
  audit: AuditRecorder;
  /** Whether admins let this space use hosted models. */
  hostedAllowedForSpace(spaceId: string): boolean;
  spaceFallbackModel?(spaceId: string): string | undefined;
  cluster?: ClusterModels;
  /** Job events: `model.loading` for a job's model, and `usage` after a hosted answer. */
  onLoading?(
    caller: GatewayCaller,
    e: { model: string; node: string; progress?: number; queuePosition?: number },
  ): void;
  onUsage?(caller: GatewayCaller, e: { model: string; usage: Usage | undefined }): void;
  fetch?: typeof fetch;
  huggingFaceToken?: () => Promise<string | undefined>;
  /** Tests shorten these. */
  tuning?: { pollMs?: number; roomTimeoutMs?: number; loadContext?: number; downloadRetryDelayMs?: number };
  log?: (line: string) => void;
}

/** The model layer, composed. The lead wires `endpoint`, `toolDeps` and `piModels` into the server. */
export function createModels(o: CreateModelsOptions) {
  const modelsDir = join(o.dataDir, "models");
  const store = new ModelStore(o.db);
  const memory: MemoryBudget = {
    physicalBytes: o.physicalBytes ?? totalmem,
    vmReservedBytes: o.vmReservedBytes,
  };
  const engine =
    o.engine ??
    new LlamaServerEngine({
      binary: o.llamaServer.binary,
      binaryArgs: o.llamaServer.args,
      env: o.llamaServer.env,
      modelsDir,
      presetPath: join(modelsDir, "router.ini"),
      log: o.log,
    });
  const manager = new ModelManager({
    engine,
    store,
    hub: o.hub,
    nodeId: o.nodeId,
    nodeName: o.nodeName,
    memory,
    pollMs: o.tuning?.pollMs,
    roomTimeoutMs: o.tuning?.roomTimeoutMs,
    loadContext: o.tuning?.loadContext,
    log: o.log,
  });
  const catalogue = new Catalogue({ config: o.config, fetch: o.fetch, token: o.huggingFaceToken });

  const person = (by: string | null): AuditRecordInput["actor"] =>
    by ? { type: "person", id: by, via: "session" } : { type: "system", id: "system" };
  const downloads = new DownloadService({
    catalogue,
    store,
    hub: o.hub,
    nodeId: o.nodeId,
    modelsDir,
    fetch: o.fetch,
    retryDelayMs: o.tuning?.downloadRetryDelayMs,
    onChanged: () => manager.sync().then(() => manager.maintain()),
    onFinished: ({ row, by, outcome, error, how }) => {
      o.audit.record({
        actor: person(by),
        action: "model.downloaded",
        outcome,
        reason: error,
        target: { type: "model", id: row.id, name: row.name },
        details: { how, source: row.source, bytes: row.bytes, node: row.nodeId },
      });
    },
  });
  const providers = new ProviderService(store, o.secrets, o.config, { fetch: o.fetch });
  const hosted = new HostedModels({
    account: o.account,
    addon: o.addon,
    config: o.config,
    allowedForSpace: o.hostedAllowedForSpace,
  });
  const hardware = new HardwareService({ engine, manager, store, nodeId: o.nodeId });
  const service = new ModelsService({
    store,
    manager,
    downloads,
    catalogue,
    providers,
    hosted,
    hardware,
    hub: o.hub,
    config: o.config,
    nodeId: o.nodeId,
    nodeName: o.nodeName,
    cluster: o.cluster,
    spaceFallbackModel: o.spaceFallbackModel,
  });
  const gateway = new ModelGateway({
    service,
    manager,
    engine,
    providers,
    hosted,
    nodeName: o.nodeName,
    cluster: o.cluster,
    fetch: o.fetch,
    onLoading: o.onLoading,
    onHostedUsage: (caller, e) => {
      o.audit.record({
        actor: caller.jobId
          ? { type: "job", id: caller.jobId, person: caller.personId, via: "job" }
          : caller.runId
            ? { type: "run", id: caller.runId, person: caller.personId, via: "run" }
            : { type: "system", id: "system" },
        action: "hosted_model.used",
        outcome: "success",
        target: { type: "model", name: e.model },
        context: { space: caller.spaceId, job: caller.jobId, run: caller.runId },
        details: e.usage
          ? { promptTokens: e.usage.promptTokens, completionTokens: e.usage.completionTokens }
          : undefined,
      });
      o.onUsage?.(caller, e);
    },
    onProviderUsage: (caller, e) => {
      if (caller.spaceId) {
        store.addProviderUsage({
          spaceId: caller.spaceId,
          model: e.model,
          provider: e.provider,
          promptTokens: e.usage.promptTokens,
          completionTokens: e.usage.completionTokens,
          estimated: e.estimated,
        });
      }
      // The job's own `usage` events come from the harness, which reads the same stream; never an estimate.
    },
  });

  const endpoint: ModelEndpointDeps = { gateway, service };
  return {
    store,
    engine,
    manager,
    catalogue,
    downloads,
    providers,
    hosted,
    hardware,
    service,
    gateway,
    /** For `mountModelEndpoint(app, models.endpoint)`. */
    endpoint,
    /** For `registerModelTools(registry, models.toolDeps({ spaceUsage }))`. */
    toolDeps(
      extra: Pick<ModelToolsDeps, "spaceUsage" | "mayAccessSpace" | "isWorkspaceAdmin" | "cluster">,
    ): ModelToolsDeps {
      return { service, manager, downloads, catalogue, providers, store, hardware, ...extra };
    },
    /** For `new PiAdapter({ models: models.piModels({ baseUrl }) })`. */
    piModels(opts: Omit<PiModelsOptions, "service">) {
      return createPiModels({ service, ...opts });
    },
    /** The memory embedding model of this node, for the memory store. */
    embedder: new LocalEmbedder({ gateway, service }),
    /** The background model of a space, for the curator; `model` reads the space's setting each time. */
    backgroundModel(spaceId: string, model: () => string | undefined) {
      return new GatewayBackgroundModel({ gateway, service, spaceId, model });
    },
    async start(): Promise<void> {
      const embeddingFile = o.config().values.memoryEmbeddingFile;
      if (embeddingFile && !service.embeddingModel()) {
        await downloads.importPath({
          path: embeddingFile,
          move: false,
          embedding: true,
          keepLoaded: true,
          by: null,
        });
      }
      await manager.start();
      await downloads.resumeInterrupted();
    },
    async stop(): Promise<void> {
      await downloads.idle();
      await manager.stop();
    },
  };
}

export type Models = ReturnType<typeof createModels>;
