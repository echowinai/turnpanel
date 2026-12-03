import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ResticRunner,
  type ResticSnapshot,
  type ResticSpawner,
  repositoryFromEnv,
  toResticNode,
  toResticSnapshot,
} from "./restic.js";
import type { BackupService, SnapshotRecord } from "./service.js";
import type { SetupResticFactory } from "./setup-restore.js";
import type {
  BackupSnapshotRef,
  BackupsStore,
  BackupTargetRef,
  ResticFactory,
  ResticOps,
  SnapshotSpace,
} from "./store.js";

/**
 * `BackupsStore` over the engine's tables (`backup_targets`, `backup_snapshots`) and secrets, for browsing and
 * restoring (backups.md sections 3, 4 and 7). `restic()` is the matching `ResticFactory`: runners for the
 * environments `repositoryEnv` hands out, through the engine's own spawner (on Linux with user namespaces, every
 * command already runs as root of the service account's namespace, so `userns` asks for nothing more).
 */
export class EngineBackupsStore implements BackupsStore {
  /** Path style per repository address, which restic takes as an option, not from the environment. */
  private readonly pathStyle = new Map<string, boolean>();

  constructor(private readonly service: BackupService) {}

  getTarget(targetId: string): BackupTargetRef | undefined {
    const t = this.service.targets.get(targetId);
    return t ? { id: t.id, name: t.name, kind: t.kind } : undefined;
  }

  getSnapshot(snapshotId: string): BackupSnapshotRef | undefined {
    const r = this.service.snapshotRecords().find((s) => s.id === snapshotId);
    return r ? toRef(r) : undefined;
  }

  listSnapshots(filter: { targetId?: string; spaceId?: string } = {}): BackupSnapshotRef[] {
    return this.service.snapshotRecords(filter).map(toRef);
  }

  /**
   * The target's repository, its credentials, and `RESTIC_PASSWORD_FILE`: the password in a 0600 file in
   * `<data>/run/backups/`, written again on every call (one per target, replaced atomically).
   */
  async repositoryEnv(targetId: string): Promise<Record<string, string>> {
    const t = this.service.targets.require(targetId);
    const repo = this.service.targets.open(t);
    const dir = this.service.runDir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `store-${t.id}.pw`);
    const temp = join(dir, `.${randomBytes(8).toString("hex")}.pw`);
    writeFileSync(temp, repo.password ?? "", { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
    this.pathStyle.set(repo.repository, repo.s3?.pathStyle === true);
    const env: Record<string, string> = { RESTIC_REPOSITORY: repo.repository, RESTIC_PASSWORD_FILE: file };
    if (repo.s3) {
      env.AWS_ACCESS_KEY_ID = repo.s3.accessKeyId;
      env.AWS_SECRET_ACCESS_KEY = repo.s3.secretAccessKey;
      if (repo.s3.sessionToken) env.AWS_SESSION_TOKEN = repo.s3.sessionToken;
      env.AWS_DEFAULT_REGION = repo.s3.region || "us-east-1";
    }
    return env;
  }

  /** The `ResticFactory` browsing and restoring take. */
  restic(): ResticFactory {
    return (env): ResticOps =>
      resticOps(
        this.service.resticForEnv(env, {
          pathStyle: this.pathStyle.get(env.RESTIC_REPOSITORY ?? "") === true,
        }),
      );
  }
}

/** The engine's runner as browsing and restoring read it (`ResticOps`), with `snapshots` for setup's restore. */
export function resticOps(
  r: ResticRunner,
): ResticOps & { snapshots(opts?: { tags?: string[] }): Promise<ResticSnapshot[]> } {
  return {
    ls: async (snapshotId, dir) => (await r.ls(snapshotId, dir)).map(toResticNode),
    dump: (snapshotId, path, opts) =>
      r.dump(snapshotId, path, opts?.archive ? { archive: opts.archive } : {}).stream,
    restore: async (snapshotId, opts) => {
      await r.restore(snapshotId, { target: opts.target, include: opts.include });
    },
    snapshots: async (opts) =>
      (await r.snapshots(opts?.tags ? { tags: opts.tags } : {})).map(toResticSnapshot),
  };
}

/**
 * Setup's restore (backups.md section 7.4) runs before there is an engine: runners for the environment it builds,
 * through the same spawner the engine uses (`turnpanel-sandbox userns` on Linux when the helper can make user
 * namespaces, so every command already runs as root of the service account's namespace and `userns` asks for
 * nothing more). `-o s3.bucket-lookup=path` in `options` is the repository's path style.
 */
export function setupResticFactory(o: {
  runner: ResticSpawner;
  baseEnv: Record<string, string>;
  runDir: string;
  cacheDir: string;
}): SetupResticFactory {
  return (env, options) =>
    resticOps(
      new ResticRunner({
        repo: repositoryFromEnv(env, { pathStyle: options.includes("s3.bucket-lookup=path") }),
        runner: o.runner,
        baseEnv: o.baseEnv,
        runDir: o.runDir,
        cacheDir: o.cacheDir,
      }),
    );
}

function toRef(r: SnapshotRecord): BackupSnapshotRef {
  const spaces: SnapshotSpace[] = r.manifest
    ? r.manifest.spaces.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        sandbox: s.sandbox,
        ...(s.icon ? { icon: s.icon } : {}),
        paths: s.paths,
        bytes: s.bytes,
      }))
    : r.spaces.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        sandbox: s.sandbox,
        ...(s.icon ? { icon: s.icon } : {}),
        bytes: s.bytes,
      }));
  return { id: r.id, targetId: r.targetId, resticId: r.resticId, at: r.at, status: r.status, spaces };
}
