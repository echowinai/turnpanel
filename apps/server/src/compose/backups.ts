import { existsSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { ApiError, runsOnHost, type SpaceVmStatus, type WorkspaceRole } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import { chooseArea, guestRootFiles, SandboxNamespaceFiles } from "../backups/areas.js";
import { SnapshotBrowser } from "../backups/browse.js";
import { SpaceDbRestoreMarks } from "../backups/marks.js";
import { NodeResticSpawner, type ResticSpawner } from "../backups/restic.js";
import { RestoreService } from "../backups/restore.js";
import type { Fetch } from "../backups/s3.js";
import { type BackupNodeSpace, BackupService } from "../backups/service.js";
import { EngineBackupsStore } from "../backups/store-impl.js";
import { registerBackupRestoreTools, registerBackupTools } from "../backups/tools.js";
import { DebugfsImageReader } from "../backups/vm-image.js";
import type { Broker } from "../broker/broker.js";
import type { Logger } from "../health/logger.js";
import type { NotificationService } from "../notifications/service.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import { probeSandbox } from "../runtime/libkrun-runtime.js";
import type { SpaceRuntime } from "../runtime/types.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { RestoredSpaces } from "../spaces/migration/restored.js";
import type { SpaceRecord, SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { Layout } from "./layout.js";

/**
 * Backups (backups.md): the engine, its tools and its scheduler. restic runs through `turnpanel-sandbox userns` on
 * Linux when the helper can make user namespaces (the same probe containers use), so every member's files are read
 * with their owners; elsewhere as the server's own user.
 */
export function composeBackups(o: {
  registry: ToolRegistry;
  config: ServerConfig;
  dataDir: string;
  node: { id: string };
  version: string;
  cluster: Database;
  secrets: WorkspaceSecrets;
  store: SpaceStore;
  layout: Layout;
  runtime: SpaceRuntime | undefined;
  /** The space database, for the shared folders' "Back up this folder". */
  spaceDb(spaceId: string): Database;
  notifications: NotificationService;
  logger: Logger;
  hostEnv: Record<string, string>;
  /** The node secret key file in use, when there is one. */
  secretKeyFile: string | undefined;
  /** The node secret key, backed up from the run's staging folder when it isn't a readable file (service.ts). */
  nodeSecretKey?: () => Buffer;
  organizationName(): string;
  workspaceId: string;
  /** Tests replace restic. */
  runner?: ResticSpawner;
  /** Tests answer for S3. */
  fetch?: Fetch;
}): BackupService {
  const cfg = o.config.values;
  const log = o.logger.child("backups");
  const runner = o.runner ?? resticSpawner(o.config, log);
  const keyFile = o.secretKeyFile && isAbsolute(o.secretKeyFile) ? resolve(o.secretKeyFile) : undefined;
  const srv = "/srv/turnpanel";
  const service = new BackupService({
    removeTree: treeRemover(o.config, runner, o.hostEnv),
    db: o.cluster,
    secrets: o.secrets,
    dataDir: o.dataDir,
    nodeId: o.node.id,
    version: o.version,
    organization: () => ({ id: o.workspaceId, name: o.organizationName() }),
    runner,
    baseEnv: o.hostEnv,
    spaces: () =>
      o.store
        .all({ includeArchived: true })
        .filter((s) => s.homeNodeId === o.node.id)
        .map(
          (s): BackupNodeSpace => ({
            id: s.id,
            name: s.name,
            kind: s.kind,
            sandbox: runsOnHost(s) ? "host" : s.sandbox,
            icon: s.icon,
            dir: o.layout.dir(s.id),
          }),
        ),
    agent: (spaceId) => {
      const space = o.store.get(spaceId);
      if (!space || runsOnHost(space) || space.sandbox !== "vm" || !o.runtime) return undefined;
      return o.runtime.status(spaceId) === "running" ? o.runtime.agent(spaceId) : undefined;
    },
    secretKeyFile: keyFile && existsSync(keyFile) ? keyFile : undefined,
    ...(o.nodeSecretKey ? { nodeSecretKey: o.nodeSecretKey } : {}),
    srvFolder: process.platform === "linux" && isDir(srv) ? srv : undefined,
    shareStore: {
      list: (spaceId) =>
        o
          .spaceDb(spaceId)
          .all<{ id: string; mount_name: string; host_path: string; backup: number }>(
            "select id, mount_name, host_path, backup from host_folders order by added_at, id",
          )
          .map((r) => ({ id: r.id, mountName: r.mount_name, hostPath: r.host_path, backup: r.backup === 1 })),
      setBackup: (spaceId, shareId, backup) => {
        o.spaceDb(spaceId).run("update host_folders set backup = ? where id = ?", [backup ? 1 : 0, shareId]);
      },
    },
    managedTargetFile: cfg.backupManagedTargetFile as string | undefined,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    notifyAdmins: (n) => {
      const admins = o.cluster
        .all<{ user_id: string }>(
          "select user_id from people where removed_at is null and role in ('owner', 'admin')",
        )
        .map((r) => r.user_id);
      o.notifications.send({
        to: admins,
        kind: "system.backups",
        title: n.title,
        body: n.body,
        ...(n.route ? { link: { route: n.route } } : {}),
        source: { kind: "system", id: "backups" },
      });
    },
    log: { info: (m, ctx) => log.info(m, ctx), warn: (m, ctx) => log.warn(m, ctx) },
  });
  registerBackupTools(o.registry, service);
  return service;
}

/**
 * How restic is started on this machine: through `turnpanel-sandbox userns` on Linux when the helper can make user
 * namespaces, otherwise as the server's own user. The engine and setup's restore (backups.md 7.4) share it.
 */
export function resticSpawner(config: ServerConfig, log?: { info(m: string): void }): ResticSpawner {
  const cfg = config.values;
  const sandbox = cfg.sandboxBinary as string;
  const probe = process.platform === "linux" && existsSync(sandbox) ? probeSandbox(sandbox) : undefined;
  if (process.platform === "linux" && !probe?.userNamespaces)
    log?.info(
      "restic runs as the server's own user here (no user namespace), so files other users own in spaces can't be backed up.",
    );
  return new NodeResticSpawner({
    binary: cfg.resticBinary as string,
    ...(probe?.userNamespaces ? { sandboxBinary: sandbox } : {}),
  });
}

/**
 * Removes a folder the server made that may hold files of members' subordinate uids (a restore's staging folder,
 * written through `turnpanel-sandbox userns`): a plain remove first, then, when that is refused and the helper can
 * make a user namespace, `turnpanel-sandbox remove`, whose namespace root owns them.
 */
export function treeRemover(
  config: ServerConfig,
  runner: ResticSpawner,
  hostEnv: Record<string, string>,
): (path: string) => Promise<void> {
  const ns = new SandboxNamespaceFiles(config.values.sandboxBinary as string, hostEnv);
  return async (path) => {
    if (!existsSync(path)) return;
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (e) {
      if (!runner.userNamespace) throw e;
      await ns.remove(path);
    }
  };
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Browsing, downloading and restoring from restore points (backups.md section 7): the engine's index and repositories
 * behind `EngineBackupsStore`, the three ways into a space's files, and restored spaces through the migration
 * import (`RestoredSpaces`). Restores cut short by a stop are settled at `start`; spaces a `replace` set aside are
 * deleted when their days are over.
 */
export function composeBackupRestore(o: {
  registry: ToolRegistry;
  broker: Broker;
  config: ServerConfig;
  service: BackupService;
  /** How restic starts here (`resticSpawner`); with a user namespace the helper removes what restores leave. */
  runner: ResticSpawner;
  cluster: Database;
  dataDir: string;
  nodeId: string;
  store: SpaceStore;
  layout: Layout;
  runtime: SpaceRuntime | undefined;
  status(spaceId: string): SpaceVmStatus;
  bringUp(space: SpaceRecord): Promise<void>;
  /** The space manager's own: it stops the VM and interrupts jobs. */
  takeDown(space: SpaceRecord): Promise<void>;
  destroy(space: SpaceRecord): Promise<void>;
  release(spaceId: string): Promise<void>;
  spaceDb(spaceId: string): Database;
  call(req: CallRequest): Promise<unknown>;
  automationsSync(spaceId: string): void;
  envChanged(spaceId: string): void;
  nodeKey(): Buffer;
  canRun(sandbox: "vm" | "container"): boolean;
  workspaceRole(personId: string): WorkspaceRole | undefined;
  hostEnv: Record<string, string>;
  logger: Logger;
}): {
  browser: SnapshotBrowser;
  restore: RestoreService;
  restored: RestoredSpaces;
  start(): void;
  stop(): void;
} {
  const cfg = o.config.values;
  const log = o.logger.child("backups");
  const backupsStore = new EngineBackupsStore(o.service);
  const runDir = join(o.dataDir, "run", "backups");
  const images =
    process.platform === "win32" ? undefined : new DebugfsImageReader({ cacheDir: join(runDir, "images") });
  const browser = new SnapshotBrowser({ store: backupsStore, restic: backupsStore.restic(), images });
  const sandbox = cfg.sandboxBinary as string;
  const ns = new SandboxNamespaceFiles(sandbox, o.hostEnv);
  // A container's files belong to subordinate uids: only the helper can remove them.
  const removeTree = treeRemover(o.config, o.runner, o.hostEnv);
  const live = (spaceId: string) => (o.status(spaceId) === "running" ? o.runtime?.agent(spaceId) : undefined);
  const restored = new RestoredSpaces({
    store: o.store,
    layout: o.layout,
    nodeId: o.nodeId,
    spaceDb: o.spaceDb,
    release: o.release,
    bringUp: o.bringUp,
    takeDown: o.takeDown,
    destroy: o.destroy,
    status: o.status,
    agent: (id) => o.runtime?.agent(id),
    call: o.call,
    automationsSync: o.automationsSync,
    envChanged: o.envChanged,
    nodeKey: o.nodeKey,
    canRun: o.canRun,
    hostAccess: () => o.config.values.hostAccess !== false,
    workspaceRole: o.workspaceRole,
    removeTree,
    log: (line) => log.info(line),
  });
  const restore = new RestoreService({
    browser,
    db: o.cluster,
    nodeId: o.nodeId,
    space: (id) => {
      const s = o.store.get(id);
      if (!s || s.archivedAt) return undefined;
      return {
        id: s.id,
        name: s.name,
        kind: s.kind,
        ...(s.kind === "regular" ? { sandbox: s.sandbox } : {}),
        running: runsOnHost(s) || o.status(s.id) === "running",
      };
    },
    ensureRunning: async (id) => {
      const s = o.store.require(id);
      if (runsOnHost(s)) return;
      if (o.status(id) !== "running") await o.bringUp(s);
      const end = Date.now() + 120_000;
      while (!live(id)?.connected) {
        if (Date.now() > end)
          throw new ApiError(
            "unavailable",
            `${s.name} didn't start in time, so its /data can't be restored.`,
          );
        await new Promise((r) => setTimeout(r, 200));
      }
    },
    area: chooseArea({
      folder: (id) => o.layout.folder(id),
      workdir: (id) => o.layout.workdir(id, "/work"),
      containerData: (id) => join(o.layout.dir(id), "disks", "data"),
      ns,
      guest: (id) => {
        const agent = live(id);
        return agent ? guestRootFiles(agent) : undefined;
      },
      images,
    }),
    importer: restored,
    archiver: restored,
    marks: new SpaceDbRestoreMarks(
      (id) => (o.store.get(id) ? o.spaceDb(id) : undefined),
      () =>
        o.store
          .all({ includeArchived: false })
          .filter((s) => s.homeNodeId === o.nodeId)
          .map((s) => s.id),
    ),
    stagingDir: runDir,
    removeStaging: removeTree,
    log: (line) => log.warn(line),
  });
  registerBackupRestoreTools(o.registry, {
    browser,
    restore,
    roles: {
      isOrgAdmin: (id) => o.broker.isWorkspaceAdmin(id),
      spaceRole: (id, spaceId) => o.broker.effectiveSpaceRole(id, spaceId),
      closed: (spaceId) => cfg.hostAccess === false && runsOnHost(o.store.get(spaceId)),
    },
  });
  let sweeper: NodeJS.Timeout | undefined;
  const sweep = () =>
    restored.sweep().catch((e: unknown) => log.warn(`Deleting set-aside spaces didn't work: ${String(e)}`));
  return {
    browser,
    restore,
    restored,
    start: () => {
      restore
        .recover()
        .then((n) => {
          if (n > 0) log.info(`${n} restore(s) were cut short by the last stop and are marked failed`);
        })
        .catch((e: unknown) => log.warn(`Settling restores cut short didn't work: ${String(e)}`));
      void sweep();
      sweeper = setInterval(sweep, 60 * 60_000);
      sweeper.unref();
    },
    stop: () => clearInterval(sweeper),
  };
}
