import type { ServerConfig } from "@turnpanel/config";
import type { AccountConnection } from "../account/account-connection.js";
import type { AddonClient } from "../addon/client.js";
import type { Broker } from "../broker/broker.js";
import type { SpaceUsageRow } from "../models/index.js";
import { createModels, type Models, type ProviderSecretStore, registerModelTools } from "../models/index.js";
import type { AuditRecorder, ToolRegistry } from "../registry/registry.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";

const MIB = 1024 * 1024;

/** Provider keys are broker-only secrets: workspace ones in the directory, a space's own in its secret store. */
function providerSecrets(spaceSecrets: SpaceSecrets, workspace: WorkspaceSecrets): ProviderSecretStore {
  return {
    async get(name, scope) {
      if (scope.kind === "workspace") return workspace.reveal(name);
      const store = spaceSecrets.secrets(scope.spaceId);
      const row = store.list().find((r) => r.name === name && r.scope === "space");
      return row ? store.reveal(row.id) : undefined;
    },
    async set(name, scope, value, by) {
      if (scope.kind === "workspace") {
        workspace.put({ name, value, by });
        return;
      }
      spaceSecrets
        .secrets(scope.spaceId)
        .put({ name, scope: "space", userId: null, binding: { mode: "broker" }, value, by });
    },
    async delete(name, scope) {
      if (scope.kind === "workspace") {
        workspace.delete(name);
        return;
      }
      const store = spaceSecrets.secrets(scope.spaceId);
      const row = store.list().find((r) => r.name === name && r.scope === "space");
      if (row) store.delete(row.id);
    },
    async has(name, scope) {
      if (scope.kind === "workspace") return workspace.get(name) !== undefined;
      return spaceSecrets
        .secrets(scope.spaceId)
        .list()
        .some((r) => r.name === name && r.scope === "space");
    },
  };
}

/** The model layer (models.md): engine, manager, providers, the endpoint's gateway, and the models tools. */
export function composeModels(o: {
  registry: ToolRegistry;
  broker: Broker;
  cluster: Database;
  hub: Hub;
  config: ServerConfig;
  dataDir: string;
  node: { id: string; name: string };
  hostEnv: Record<string, string>;
  store: SpaceStore;
  runtime: SpaceRuntime | undefined;
  spaceSecrets: SpaceSecrets;
  workspaceSecrets: WorkspaceSecrets;
  account: AccountConnection;
  addon: AddonClient;
  audit: AuditRecorder;
  space(spaceId: string): { db: Database; events: { append(jobId: string, drafts: never[]): unknown } };
  /** Appends a job event for a model answer; the composition root owns how a job's events are stored. */
  jobEvent(spaceId: string, jobId: string, draft: unknown): void;
  log(line: string): void;
}): { models: Models; spaceUsage(): SpaceUsageRow[] } {
  const spaceSetting = (spaceId: string, key: string): unknown => {
    const row = o
      .space(spaceId)
      .db.get<{ value: string }>("select value from space_settings where key = ?", [key]);
    return row ? JSON.parse(row.value) : undefined;
  };

  const localSpaces = () =>
    o.store.all({ includeArchived: false }).filter((s) => s.kind === "regular" && s.homeNodeId === o.node.id);

  const models = createModels({
    db: o.cluster,
    hub: o.hub,
    config: () => o.config,
    dataDir: o.dataDir,
    nodeId: o.node.id,
    nodeName: o.node.name,
    llamaServer: { binary: o.config.values.llamaServerBinary as string, env: o.hostEnv },
    // Memory the running VMs hold, so a model is only loaded where there is room (models.md §3). A container holds
    // none: its memory is at most a ceiling, and an uncapped one has none.
    vmReservedBytes: () =>
      o.runtime
        ? localSpaces()
            .filter((s) => s.sandbox !== "container" && o.runtime?.status(s.id) === "running")
            .reduce((sum, s) => sum + s.resources.memoryMiB * MIB, 0)
        : 0,
    secrets: providerSecrets(o.spaceSecrets, o.workspaceSecrets),
    account: o.account,
    addon: o.addon,
    audit: o.audit,
    hostedAllowedForSpace: (spaceId) => {
      const row = o.cluster.get<{ settings: string }>("select settings from workspace limit 1");
      const allowed = (
        row ? (JSON.parse(row.settings) as { hostedModels?: { allowedSpaces?: "all" | string[] } }) : {}
      ).hostedModels?.allowedSpaces;
      return allowed === undefined || allowed === "all" || allowed.includes(spaceId);
    },
    spaceFallbackModel: (spaceId) => spaceSetting(spaceId, "fallback_model") as string | undefined,
    onLoading: (caller, e) => {
      if (caller.spaceId && caller.jobId)
        o.jobEvent(caller.spaceId, caller.jobId, { kind: "model.loading", data: e });
    },
    onUsage: (caller, e) => {
      if (caller.spaceId && caller.jobId && e.usage) {
        o.jobEvent(caller.spaceId, caller.jobId, {
          kind: "usage",
          data: {
            inputTokens: e.usage.promptTokens,
            outputTokens: e.usage.completionTokens,
            model: e.model.startsWith("hosted/") ? e.model : `hosted/${e.model}`,
            source: "turnpanel_hosted",
          },
        });
      }
    },
    log: o.log,
  });

  const spaceUsage = (): SpaceUsageRow[] =>
    localSpaces().map((s) => {
      const base: SpaceUsageRow = { spaceId: s.id, reservedMemoryMiB: s.resources.memoryMiB };
      if (o.runtime?.status(s.id) !== "running") return base;
      try {
        const m = o.runtime.metrics(s.id);
        return {
          ...base,
          usedMemoryMiB: Math.round(m.rssBytes / MIB),
          diskUsedGiB: Math.round((m.diskBytes / 1024 ** 3) * 10) / 10,
        };
      } catch {
        return base;
      }
    });

  registerModelTools(
    o.registry,
    models.toolDeps({
      spaceUsage,
      mayAccessSpace: (personId, spaceId) => o.broker.effectiveSpaceRole(personId, spaceId) !== undefined,
      isWorkspaceAdmin: (personId) => o.broker.isWorkspaceAdmin(personId),
    }),
  );
  return { models, spaceUsage };
}
