import { ApiError, appTools, type Principal, type SpaceVmStatus, spaceVmStatus } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { AuditLog } from "../audit/log.js";
import { importVmDisk } from "../cluster/container-import.js";
import {
  ClusterService,
  type ClusterServiceOptions,
  type MoveHooks,
  registerNodeTools,
} from "../cluster/index.js";
import { SqliteRaftStorage } from "../cluster/raft/sqlite-storage.js";
import { isSolo, Replication } from "../cluster/replication.js";
import type { ForwardedConnection, StreamSocketLike } from "../cluster/routing.js";
import type { NodeIdentity } from "../nodes/node-identity.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { SpaceContexts } from "../spaces/space-contexts.js";
import type { SpaceManager } from "../spaces/space-manager.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";

/**
 * Replication of the directory, made as soon as the cluster database is open so the writes made while
 * the server starts are covered too. It records only when the saved membership has another node in it
 * (cluster.md section 3); on a one-node cluster it costs nothing.
 */
export function createReplication(
  cluster: Database,
  node: { id: string },
  log: (line: string) => void,
): Replication {
  const replication = new Replication(cluster, { selfId: node.id, log });
  const storage = new SqliteRaftStorage(cluster);
  const config = storage.lastConfig()?.config ?? storage.load().baseConfig;
  replication.setActive(!isSolo(config, node.id));
  return replication;
}

/** Splits `host:port` as the settings give it. */
export function parseListen(address: string): { host: string; port: number } {
  const at = address.lastIndexOf(":");
  return { host: address.slice(0, at), port: Number(address.slice(at + 1)) };
}

export interface ClusterParts {
  service: ClusterService;
  remoteStatuses(nodeId: string, ids: string[]): Promise<Map<string, SpaceVmStatus>>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * The registry with `call` replaced by the cluster's router: a call for a space homed on another node is
 * forwarded there, anything else runs here. Every entry point (HTTP tool routes, MCP, the app bridge) uses
 * it. It shares everything else with the real registry. Until the cluster is up, calls run here.
 */
export function routedRegistry(
  registry: ToolRegistry,
  router: () => { call(req: CallRequest): Promise<unknown> } | undefined,
): ToolRegistry {
  return Object.create(registry, {
    call: {
      value: async (req: CallRequest) => {
        const result = await (router() ?? registry).call(req);
        if (req.principal.caller !== "director" || req.tool !== appTools.appsInstall.name || req.confirmedBy)
          return result;
        const review = appTools.appsInstall.output.parse(result);
        if (review.status !== "needs_approval") return result;
        const space = req.space ?? req.principal.directorSpaceId;
        const added = review.capabilities
          .filter((c) => c.added)
          .map((c) => `${c.description} (${c.capability})`)
          .join(", ");
        return registry.requestConfirmation(
          req.principal,
          appTools.appsInstall,
          space,
          { appId: review.appId, approvedHash: review.manifestHash },
          `Install ${review.appId} ${review.version} in ${space} with new access to ${added}`,
          { job: req.principal.jobId, space, request: req.requestId },
        );
      },
    },
  }) as ToolRegistry;
}

/** The cluster service and the routed registry (cluster.md, docs/specs/api.md section 3). */
export function composeCluster(o: {
  config: ServerConfig;
  dataDir: string;
  cluster: Database;
  node: NodeIdentity;
  nodeKey: { get(): Buffer };
  dataKey: { get(): Buffer; set(key: Buffer): void };
  audit: AuditLog;
  version: string;
  registry: ToolRegistry;
  replication: Replication;
  runtime: SpaceRuntime | undefined;
  contexts: () => SpaceContexts;
  manager: () => SpaceManager;
  store: SpaceStore;
  /** The direct listener's address as run (`opts.listen` or the setting). */
  directListen: string;
  streams: (socket: StreamSocketLike, principal: Principal) => ForwardedConnection;
  /** Tests: faster timers, discovery off, a free port. */
  overrides?: Partial<ClusterServiceOptions>;
  log: (line: string) => void;
}): ClusterParts {
  const cfg = o.config.values;
  const listen = parseListen(cfg.clusterListen as string);
  const widenOnInvite = o.config.sources.clusterListen === "default";
  // A direct listener on an ephemeral port (tests, several servers on one machine) gets the same for node links.
  if (widenOnInvite && o.directListen.endsWith(":0")) listen.port = 0;

  const hooks: MoveHooks = {
    async importDisk(staging) {
      if (!o.runtime?.capabilities().containers)
        throw new ApiError("unavailable", "Container execution is unavailable.");
      try {
        await importVmDisk(staging, cfg.sandboxBinary as string);
      } catch (error) {
        o.log(`Container import failed: ${error instanceof Error ? error.message : "unknown error"}`);
        throw new ApiError(
          "conflict",
          "The Linux node could not verify and import the VM disk. Check the node log, free space and FUSE tools before retrying.",
        );
      }
    },
    async pause(spaceId, { force }) {
      const jobs = o.contexts().get(spaceId).jobs;
      const running = jobs.runningTurns();
      if (running > 0 && !force) {
        throw new ApiError(
          "conflict",
          `${running} job${running === 1 ? " is" : "s are"} running in this space. Wait for ${running === 1 ? "it" : "them"} to finish, or confirm the move to stop ${running === 1 ? "it" : "them"}.`,
        );
      }
      jobs.pause();
      if (running > 0) await jobs.interruptAll();
    },
    async stop(spaceId) {
      const wasRunning = o.runtime?.status(spaceId) === "running";
      await o.manager().takeDown(o.store.require(spaceId), "stop");
      return { wasRunning };
    },
    async resume(spaceId, { wasRunning }) {
      o.contexts().get(spaceId).jobs.resume();
      if (wasRunning) await o.manager().bringUp(o.store.require(spaceId));
    },
    async start(spaceId) {
      const space = o.store.require(spaceId);
      o.contexts().get(spaceId);
      await o.manager().bringUp(space);
    },
    async release(spaceId) {
      await o.contexts().release(spaceId);
    },
  };

  const service = new ClusterService({
    ...(cfg.containerNode ? { containerNode: cfg.containerNode } : {}),
    dataDir: o.dataDir,
    db: o.cluster,
    identity: o.node,
    nodeSecretKey: () => o.nodeKey.get(),
    getDataKey: () => o.dataKey.get(),
    onDataKey: (key) => o.dataKey.set(key),
    audit: o.audit,
    version: o.version,
    capabilities: {
      vm: o.runtime?.capabilities().vms ?? false,
      container: o.runtime?.capabilities().containers ?? false,
      gpu: false,
      public: false,
    },
    ...(!widenOnInvite && listen.host === "127.0.0.1"
      ? { discovery: false as const, advertise: (port: number) => [`127.0.0.1:${port}`] }
      : {}),
    listen: { host: listen.host, port: listen.port, widenOnInvite },
    hooks,
    replication: o.replication,
    // Discovery announces this node on the local network; it is off in air-gapped mode like other outside traffic.
    ...(cfg.airGap === true ? { discovery: false as const } : {}),
    log: o.log,
    ...o.overrides,
  });
  service.attachRegistry((req: CallRequest) => o.registry.call(req));
  service.attachStreams(o.streams);
  registerNodeTools(o.registry, service);

  let detachSeals: (() => void) | undefined;
  return {
    service,
    async remoteStatuses(nodeId, ids) {
      const reply = await service.nodeLinks.request(nodeId, "spaces.statuses", ids, 1500);
      const statuses = new Map<string, SpaceVmStatus>();
      if (reply && typeof reply === "object")
        for (const id of ids) {
          const status = spaceVmStatus.safeParse((reply as Record<string, unknown>)[id]);
          if (status.success) statuses.set(id, status.data);
        }
      return statuses;
    },
    async start() {
      await service.start();
      service.nodeLinks.handle("spaces.statuses", (ids) => {
        if (!Array.isArray(ids)) return {};
        return Object.fromEntries(
          ids
            .filter((id) => typeof id === "string" && o.store.get(id)?.homeNodeId === o.node.id)
            .map((id) => [id, o.manager().status(id)]),
        );
      });

      // Signed seals of this node's audit chain are copied to every node through the directory (audit.md section 5).
      detachSeals = service.anchorSeals(o.audit);
    },
    async stop() {
      detachSeals?.();
      await service.stop();
    },
  };
}
