import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ServerConfig, V1Locations } from "@turnpanel/config";
import type { AppService } from "../apps/service.js";
import type { AutomationService } from "../automations/service.js";
import { ProgramState } from "../automations/state.js";
import { createPasswordLink } from "../identity/password-link.js";
import type { IdentityContext } from "../identity/people.js";
import { osKeySource, registerImportTools, V1Importer } from "../import-v1/index.js";
import { v1AppDataCandidates, v1AppDataDir } from "../import-v1/paths.js";
import type { SpaceKnowledge } from "../knowledge/space-knowledge.js";
import type { Models } from "../models/index.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { Hub } from "../stream/hub.js";
import type { Layout } from "./layout.js";

/** The first-start importer for a v1 install (v1-migration.md): its tools and the handles it needs into each space. */
export function composeImporter(o: {
  registry: ToolRegistry;
  dataDir: string;
  cluster: Database;
  identity: IdentityContext;
  store: SpaceStore;
  hub: Hub;
  config: ServerConfig;
  nodeId: string;
  superSpaceId: string;
  canRunSpaces: boolean;
  sandbox?: "vm" | "container";
  detect: V1Locations;
  layout: Layout;
  linkKey: Buffer;
  publicUrl(): string;
  space(spaceId: string): { db: Database };
  knowledge: SpaceKnowledge;
  automations(spaceId: string): AutomationService;
  apps: { service: AppService };
  models: Models;
  workspaceSecrets: WorkspaceSecrets;
  spaceSecrets: SpaceSecrets;
}): V1Importer {
  const importer = new V1Importer({
    dataDir: o.dataDir,
    cluster: o.cluster,
    identity: o.identity,
    spaces: o.store,
    hub: o.hub,
    config: () => o.config,
    nodeId: o.nodeId,
    superSpaceId: o.superSpaceId,
    canRunSpaces: o.canRunSpaces,
    ...(o.sandbox ? { sandbox: o.sandbox } : {}),
    detect: o.detect,
    v1Key: osKeySource({
      platform: o.detect.platform,
      // The folder v1's data is really in (it may still be under ALEX), where a headless v1 keeps its key file.
      appData: v1AppDataCandidates(o.detect).find((p) => existsSync(p)) ?? v1AppDataDir(o.detect),
      credentialsDirectory: o.config.credentialsDirectory,
    }),
    space: (spaceId) => {
      const { db } = o.space(spaceId);
      return {
        spaceId,
        folder: o.layout.folder(spaceId),
        db,
        state: new ProgramState(db),
        syncMemory: () => o.knowledge.memory(spaceId).sync({ silent: true }),
        syncSkills: () => o.knowledge.skills(spaceId).sync(),
        automations: {
          sync: () => o.automations(spaceId).sync(),
          list: () => o.automations(spaceId).list(),
          consent: (id, personId, grant) => o.automations(spaceId).consent(id, personId, grant),
        },
      };
    },
    workspaceSecrets: o.workspaceSecrets,
    spaceSecrets: o.spaceSecrets,
    apps: {
      write: (spaceId, appId, files, deletions) => o.apps.service.write(spaceId, appId, files, deletions),
      appDatabase: (spaceId, appId) => o.apps.service.appDatabase(spaceId, appId),
    },
    models: {
      store: o.models.store,
      modelsDir: join(o.dataDir, "models"),
      changed: () => o.models.manager.sync().then(() => o.models.manager.maintain()),
    },
    providers: { set: (input, by) => o.models.providers.set(input, by) },
    workDir: (spaceId) =>
      o.store.get(spaceId)?.kind === "super" ? join(o.layout.dir(spaceId), "work") : undefined,
    passwordLink: async (personId) =>
      `${o.publicUrl()}/password-link?token=${(await createPasswordLink(o.identity, o.linkKey, personId)).token}`,
  });
  registerImportTools(o.registry, { importer });
  return importer;
}
