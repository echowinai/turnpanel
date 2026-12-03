import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type backupTools, type healthTools, newId } from "@turnpanel/api";

type HealthStatus = healthTools.HealthStatus;

import type { GuestAgentClient } from "../runtime/types.js";
import type { Database } from "../storage/database.js";
import { copyDatabases, integrityCheck, sha256 } from "./databases.js";
import { buildLayout, type LayoutShare, type LayoutSpace, pathsView, spacePathFor } from "./layout.js";
import { looksLikeRecoveryKey, newRecoveryKey, normalizeRecoveryKey } from "./recovery-key.js";
import {
  type BackupProgress,
  type BackupSummary,
  type ResticRepository,
  ResticRunner,
  type ResticSpawner,
  repositoryFromEnv,
} from "./restic.js";
import { checkBucket, type Fetch } from "./s3.js";
import { intervalMs, isDue, nextDue } from "./schedule.js";
import {
  type BackupSecretStore,
  type PlanRecord,
  repositoryPrefix,
  s3Repository,
  type TargetRecord,
  TargetStore,
} from "./targets.js";
import { buildView, removeView, type ViewItem } from "./view.js";

type BackupManifest = backupTools.BackupManifest;
type BackupRunView = backupTools.BackupRunView;
type BackupTargetView = backupTools.BackupTargetView;
type BackupPlanView = backupTools.BackupPlanView;
type RestorePointView = backupTools.RestorePointView;
type BackupProgressView = backupTools.BackupProgressView;

/**
 * The backup engine (backups.md sections 3 to 6): targets, plans, the scheduler, runs, retention, the index of
 * restore points and the checks. Tools (`tools.ts`) and the host commands call it; browsing and restoring use
 * `restic(targetId)` and `snapshotRecord(id)`.
 */

/** A space this node is home to, as a run backs it up. */
export interface BackupNodeSpace extends LayoutSpace {}

export interface BackupServiceDeps {
  db: Database;
  secrets: BackupSecretStore;
  dataDir: string;
  nodeId: string;
  version: string;
  organization(): { id: string; name: string };
  runner: ResticSpawner;
  /** PATH, HOME and the like for restic; never the server's own settings. */
  baseEnv: Record<string, string>;
  /** The spaces this node is home to. */
  spaces(): BackupNodeSpace[];
  /** A running VM space's guest agent, or undefined when the VM isn't running. */
  agent?(spaceId: string): GuestAgentClient | undefined;
  /** The node secret key file, when it is outside the data folder. */
  secretKeyFile?: string | undefined;
  /**
   * The node secret key itself, for installs whose key isn't a file the backup can read in place: a systemd
   * credential (Linux system installs and TurnPanel Cloud, where secret_key_file is unset) or the OS keychain
   * (the desktop app). Each run writes it into its own staging folder and backs it up as `org/.node-secret-key`
   * (§4), so a restore on a new machine can open the organization's secrets; the copy is deleted when the run ends.
   */
  nodeSecretKey?: () => Buffer;
  /** `/srv/turnpanel`, for Computer on a server. */
  srvFolder?: string | undefined;
  /** The spaces' shared host folders and their "Back up this folder" switch (`host_folders.backup`). */
  shareStore?: {
    list(spaceId: string): { id: string; mountName: string; hostPath: string; backup: boolean }[];
    setBackup(spaceId: string, shareId: string, backup: boolean): void;
  };
  /** `backup_managed_target_file`. */
  managedTargetFile?: string | undefined;
  /**
   * Removes a folder a plain remove can't: one holding members' subordinate-uid files, left by a restore cut short
   * (through `turnpanel-sandbox remove`). Without it such a folder is left where it is.
   */
  removeTree?(path: string): Promise<void>;
  /** For the connection check; tests answer for S3. */
  fetch?: Fetch;
  /** Tells organization admins (notifications.md, type `system`). */
  notifyAdmins?(n: { title: string; body: string; route?: string }): void;
  log?: {
    info(m: string, ctx?: Record<string, unknown>): void;
    warn(m: string, ctx?: Record<string, unknown>): void;
  };
  clock?: () => Date;
  /** How often the scheduler looks; a minute. */
  tickMs?: number;
}

export interface SnapshotRecord {
  id: string;
  targetId: string;
  resticId: string;
  nodeId: string;
  runId: string | null;
  at: string;
  bytesAdded: number | null;
  bytesTotal: number | null;
  spaces: backupTools.RestorePointView["spaces"];
  manifest: BackupManifest | null;
  status: "ok" | "partial" | "failed";
  verifiedAt: string | null;
  pinned: boolean;
}

interface RunRow {
  id: string;
  target_id: string;
  node_id: string;
  trigger: BackupRunView["trigger"];
  attempt: number;
  started_at: string;
  finished_at: string | null;
  state: BackupRunView["state"];
  bytes_added: number | null;
  files: number | null;
  error: string | null;
  snapshot_id: string | null;
  progress: string | null;
  next_retry_at: string | null;
}

interface SnapshotRow {
  id: string;
  target_id: string;
  restic_id: string;
  node_id: string;
  run_id: string | null;
  at: string;
  bytes_added: number | null;
  bytes_total: number | null;
  spaces: string;
  manifest: string | null;
  status: "ok" | "partial" | "failed";
  verified_at: string | null;
  pinned: number;
}

interface ActiveRun {
  runId: string;
  targetId: string;
  abort: AbortController;
  progress: BackupProgressView;
  done: Promise<BackupRunView>;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Retries after a failure: 10 and 30 minutes later (backups.md section 6, step 5). */
const RETRY_DELAYS = [10 * MINUTE, 30 * MINUTE];
/** A VM data disk with less than this allocated is copied while the guest holds it frozen. */
const FREEZE_LIMIT = 4 * 1024 ** 3;
const FREEZE_SECONDS = 20;
const CHECK_SLICES = 28;

function toRun(r: RunRow, live?: ActiveRun): BackupRunView {
  return {
    id: r.id,
    targetId: r.target_id,
    nodeId: r.node_id,
    trigger: r.trigger,
    attempt: r.attempt,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    state: r.state,
    bytesAdded: r.bytes_added,
    files: r.files,
    error: r.error,
    snapshotId: r.snapshot_id,
    progress: live?.progress ?? (r.progress ? (JSON.parse(r.progress) as BackupProgressView) : null),
    nextRetryAt: r.next_retry_at,
  };
}

function toSnapshot(r: SnapshotRow): SnapshotRecord {
  let manifest: BackupManifest | null = null;
  if (r.manifest) {
    try {
      manifest = JSON.parse(r.manifest) as BackupManifest;
    } catch {
      manifest = null;
    }
  }
  return {
    id: r.id,
    targetId: r.target_id,
    resticId: r.restic_id,
    nodeId: r.node_id,
    runId: r.run_id,
    at: r.at,
    bytesAdded: r.bytes_added,
    bytesTotal: r.bytes_total,
    spaces: JSON.parse(r.spaces) as SnapshotRecord["spaces"],
    manifest,
    status: r.status,
    verifiedAt: r.verified_at,
    pinned: r.pinned === 1,
  };
}

export class BackupService {
  readonly targets: TargetStore;
  private readonly clock: () => Date;
  private readonly active = new Map<string, ActiveRun>();
  private timer: NodeJS.Timeout | undefined;
  private managedProblem: string | null = null;

  constructor(private readonly d: BackupServiceDeps) {
    this.clock = d.clock ?? (() => new Date());
    this.targets = new TargetStore(d.db, d.secrets, () => d.organization().id, this.clock);
  }

  /** `<data>/run/backups`: each command's password file, and `BackupsStore.repositoryEnv`'s. */
  get runDir(): string {
    return join(this.d.dataDir, "run", "backups");
  }

  private now(): Date {
    return this.clock();
  }

  /** restic for one target's repository; browsing, downloading and restoring use this too. */
  restic(targetId: string, password?: string): ResticRunner {
    return this.resticOf(this.targets.require(targetId), password);
  }

  /**
   * restic over a repository's environment (`RESTIC_REPOSITORY`, `RESTIC_PASSWORD_FILE`, `AWS_*`), as
   * `BackupsStore.repositoryEnv` hands it out; the password file is used where it is and left there.
   */
  resticForEnv(env: Record<string, string>, opts: { pathStyle?: boolean } = {}): ResticRunner {
    return new ResticRunner({
      repo: repositoryFromEnv(env, opts),
      runner: this.d.runner,
      baseEnv: this.d.baseEnv,
      runDir: this.runDir,
      cacheDir: join(this.d.dataDir, "cache", "restic"),
    });
  }

  /** A target's repository with what opens it (a move through the target, migration.md section 4.2). */
  repositoryOf(targetId: string): ResticRepository {
    return this.targets.open(this.targets.require(targetId));
  }

  /** A runner for any repository, with this engine's spawner (the user namespace where there is one). */
  resticFor(repo: ResticRepository): ResticRunner {
    return new ResticRunner({
      repo,
      runner: this.d.runner,
      baseEnv: this.d.baseEnv,
      runDir: this.runDir,
      cacheDir: join(this.d.dataDir, "cache", "restic"),
    });
  }

  private resticOf(t: TargetRecord, password?: string): ResticRunner {
    return new ResticRunner({
      repo: this.targets.open(t, password),
      runner: this.d.runner,
      baseEnv: this.d.baseEnv,
      runDir: this.runDir,
      cacheDir: join(this.d.dataDir, "cache", "restic"),
    });
  }

  // ===================================================================================== targets

  listTargets(): BackupTargetView[] {
    return this.targets.list().map((t) => this.targetView(t));
  }

  targetView(t: TargetRecord): BackupTargetView {
    const live = [...this.active.values()].find((a) => a.targetId === t.id);
    const health = this.targetHealth(t);
    const plan = this.targets.plan(t.id);
    const last = this.lastGood(t.id);
    const count =
      this.d.db.get<{ n: number }>("select count(*) as n from backup_snapshots where target_id = ?", [t.id])
        ?.n ?? 0;
    return {
      id: t.id,
      name: t.name,
      kind: t.kind,
      endpoint: t.kind === "managed" ? (t.managed?.repository ?? "") : (t.endpoint ?? ""),
      region: t.region ?? t.managed?.regionHint ?? null,
      bucket: t.bucket ?? "",
      prefix: t.prefix || null,
      pathStyle: t.pathStyle,
      accessKeyId: t.accessKeyId,
      repository: this.targets.repositoryOf(t),
      locked: t.kind === "managed",
      note: t.managed?.note ?? null,
      planEditable: this.targets.planEditable(t),
      hasRecoveryKey: t.recoveryKeyId !== null,
      createdBy: t.createdBy,
      createdAt: t.createdAt,
      lastOkAt: t.lastOkAt,
      lastError: t.lastError,
      state: {
        health: health.status === "unknown" ? "info" : health.status,
        healthMessage: health.status === "pass" ? null : health.detail,
        lastOkAt: last?.at ?? null,
        nextRunAt: plan.enabled ? nextDue(plan.schedule, this.now()).toISOString() : null,
        bytesUsed: t.bytesUsed,
        restorePoints: count,
        unreadable: last?.manifest ? readableNames(last.manifest) : [],
        runningRunId: live?.runId ?? null,
      },
    };
  }

  /**
   * `backups.targets.add` (backups.md section 3): the connection check, then a new repository with a recovery key,
   * or the one already there opened with `existingPassword` (its password or recovery key) and given a key of this
   * machine's own.
   */
  async addTarget(
    input: {
      name: string;
      endpoint: string;
      region?: string | undefined;
      bucket: string;
      prefix?: string | undefined;
      pathStyle?: boolean | undefined;
      accessKeyId: string;
      secretAccessKey: string;
      existingPassword?: string | undefined;
    },
    by: string | null,
  ): Promise<{
    target: BackupTargetView;
    recoveryKey: string | null;
    joined: boolean;
    checks: backupTools.TargetCheck[];
  }> {
    const org = this.d.organization();
    const prefix = (input.prefix ?? "").replace(/^\/+|\/+$/g, "");
    const region = input.region?.trim() || null;
    const steps = await checkBucket(
      {
        endpoint: input.endpoint,
        bucket: input.bucket,
        region: region ?? "us-east-1",
        pathStyle: input.pathStyle === true,
        accessKeyId: input.accessKeyId,
        secretAccessKey: input.secretAccessKey,
      },
      repositoryPrefix(prefix, org.id),
      { ...(this.d.fetch ? { fetch: this.d.fetch } : {}), now: this.clock },
    );
    const checks: backupTools.TargetCheck[] = [...steps];
    const failed = steps.find((s) => !s.ok);
    if (failed) {
      throw new ApiError("invalid_input", failed.message, { reason: "connection_check", checks });
    }
    const id = newId("backupTarget");
    const temp: TargetRecord = {
      id,
      name: input.name,
      kind: "s3",
      endpoint: input.endpoint,
      region,
      bucket: input.bucket,
      prefix,
      pathStyle: input.pathStyle === true,
      accessKeyId: input.accessKeyId,
      managed: null,
      recoveryKeyId: null,
      bytesUsed: null,
      createdBy: by,
      createdAt: this.now().toISOString(),
      lastOkAt: null,
      lastError: null,
      lastCheckAt: null,
      checkSlice: 0,
      lastPruneAt: null,
      lastVerifyAt: null,
    };
    const repoFor = (password: string) =>
      new ResticRunner({
        repo: {
          repository: s3Repository({ endpoint: input.endpoint, bucket: input.bucket, prefix }, org.id),
          password,
          s3: {
            accessKeyId: input.accessKeyId,
            secretAccessKey: input.secretAccessKey,
            region: region ?? "us-east-1",
            pathStyle: input.pathStyle === true,
          },
        },
        runner: this.d.runner,
        baseEnv: this.d.baseEnv,
        runDir: this.runDir,
        cacheDir: join(this.d.dataDir, "cache", "restic"),
      });
    const password = randomBytes(32).toString("base64");
    let result: Awaited<ReturnType<BackupService["openOrInit"]>>;
    try {
      result = await this.openOrInit(repoFor, password, input.existingPassword);
    } catch (e) {
      if (e instanceof ApiError) {
        checks.push({ step: "repository", ok: false, message: e.message });
        throw new ApiError(e.code, e.message, { ...e.details, checks });
      }
      throw e;
    }
    checks.push({
      step: "repository",
      ok: true,
      message: result.joined ? "The repository that was there is opened." : "A new repository was made.",
    });
    const record = this.targets.insertS3({
      id,
      name: input.name,
      endpoint: temp.endpoint as string,
      region,
      bucket: input.bucket,
      prefix,
      pathStyle: temp.pathStyle,
      accessKeyId: input.accessKeyId,
      secretAccessKey: input.secretAccessKey,
      password,
      recoveryKeyId: result.recoveryKeyId,
      by,
    });
    if (result.joined) {
      // A new machine joining an old repository: its restore points are listed at once (backups.md section 4).
      this.rebuildIndex(id).catch((e: unknown) =>
        this.d.log?.warn(`Reading the restore points of ${input.name} failed: ${(e as Error).message}`),
      );
    }
    return {
      target: this.targetView(record),
      recoveryKey: result.recoveryKey,
      joined: result.joined,
      checks,
    };
  }

  /**
   * Opens the repository at the address with `existing`, giving this machine `password` as a key of its own, or
   * makes it with `password` and a recovery key when there is none.
   */
  private async openOrInit(
    repoFor: (password: string) => ResticRunner,
    password: string,
    existing: string | undefined,
  ): Promise<{ joined: boolean; recoveryKey: string | null; recoveryKeyId: string | null }> {
    const given = existing
      ? looksLikeRecoveryKey(existing)
        ? normalizeRecoveryKey(existing)
        : existing.replace(/\r?\n$/, "")
      : undefined;
    const probe = repoFor(given ?? password);
    let exists: boolean;
    try {
      exists = await probe.exists();
    } catch (e) {
      if (e instanceof ApiError && e.details?.reason === "wrong_password") {
        if (!given)
          throw new ApiError(
            "conflict",
            "A TurnPanel backup repository is already at that bucket and prefix. Give its password or recovery key to use it, or choose another prefix.",
            { reason: "repository_exists" },
          );
        throw new ApiError("forbidden", "That password or recovery key doesn't open the repository there.", {
          reason: "wrong_password",
        });
      }
      throw e;
    }
    if (exists) {
      if (!given) {
        // Opened with a random password: can't happen with restic, but never take over a repository unasked.
        throw new ApiError("conflict", "A backup repository is already there.", {
          reason: "repository_exists",
        });
      }
      // This machine's own key, so the given secret stays only the admin's.
      await probe.keyAdd(password, { host: this.d.nodeId, user: "turnpanel" });
      const keys = await probe.keyList().catch(() => []);
      const recoveryKeyId = looksLikeRecoveryKey(given) ? (keys.find((k) => k.current)?.id ?? null) : null;
      return { joined: true, recoveryKey: null, recoveryKeyId };
    }
    if (given) {
      throw new ApiError("not_found", "There is no backup repository at that bucket and prefix to open.", {
        reason: "no_repository",
      });
    }
    const fresh = repoFor(password);
    await fresh.init();
    const words = newRecoveryKey();
    const recoveryKeyId = await fresh.keyAdd(words, { host: "recovery", user: "recovery-key" });
    return { joined: false, recoveryKey: words, recoveryKeyId };
  }

  async updateTarget(
    input: {
      targetId: string;
      name?: string | undefined;
      endpoint?: string | undefined;
      region?: string | undefined;
      pathStyle?: boolean | undefined;
      accessKeyId?: string | undefined;
      secretAccessKey?: string | undefined;
    },
    by: string | null,
  ): Promise<BackupTargetView> {
    const t = this.targets.requireEditable(input.targetId);
    const connection =
      input.endpoint !== undefined ||
      input.region !== undefined ||
      input.pathStyle !== undefined ||
      input.accessKeyId !== undefined ||
      input.secretAccessKey !== undefined;
    if (connection) {
      const secret = input.secretAccessKey ?? this.targets.open(t).s3?.secretAccessKey ?? "";
      const next = {
        endpoint: input.endpoint ?? (t.endpoint as string),
        bucket: t.bucket as string,
        region: (input.region !== undefined ? input.region.trim() : t.region) || "us-east-1",
        pathStyle: input.pathStyle ?? t.pathStyle,
        accessKeyId: input.accessKeyId ?? (t.accessKeyId as string),
        secretAccessKey: secret,
      };
      const steps = await checkBucket(next, repositoryPrefix(t.prefix, this.d.organization().id), {
        ...(this.d.fetch ? { fetch: this.d.fetch } : {}),
        now: this.clock,
      });
      const failed = steps.find((s) => !s.ok);
      if (failed)
        throw new ApiError("invalid_input", failed.message, { reason: "connection_check", checks: steps });
    }
    const updated = this.targets.updateS3(
      t.id,
      {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.endpoint !== undefined ? { endpoint: input.endpoint } : {}),
        ...(input.region !== undefined ? { region: input.region.trim() || null } : {}),
        ...(input.pathStyle !== undefined ? { pathStyle: input.pathStyle } : {}),
        ...(input.accessKeyId !== undefined ? { accessKeyId: input.accessKeyId } : {}),
        ...(input.secretAccessKey !== undefined ? { secretAccessKey: input.secretAccessKey } : {}),
      },
      by,
    );
    return this.targetView(updated);
  }

  removeTarget(targetId: string, confirmName?: string): void {
    const t = this.targets.requireEditable(targetId);
    if (confirmName !== undefined && confirmName.trim() !== t.name)
      throw new ApiError("invalid_input", `Type the target's name, "${t.name}", to remove it.`, {
        reason: "confirm_name",
      });
    if ([...this.active.values()].some((a) => a.targetId === targetId))
      throw new ApiError("conflict", "A backup to this target is running. Cancel it first.", {
        reason: "running",
      });
    this.targets.remove(targetId);
  }

  /** `backups.targets.test`: the connection check again, and the repository opened with the kept password. */
  async testTarget(targetId: string): Promise<{ ok: boolean; checks: backupTools.TargetCheck[] }> {
    const t = this.targets.require(targetId);
    const checks: backupTools.TargetCheck[] = [];
    if (t.kind === "s3") {
      const repo = this.targets.open(t);
      checks.push(
        ...(await checkBucket(
          {
            endpoint: t.endpoint as string,
            bucket: t.bucket as string,
            region: t.region || "us-east-1",
            pathStyle: t.pathStyle,
            accessKeyId: t.accessKeyId as string,
            secretAccessKey: repo.s3?.secretAccessKey ?? "",
          },
          repositoryPrefix(t.prefix, this.d.organization().id),
          { ...(this.d.fetch ? { fetch: this.d.fetch } : {}), now: this.clock },
        )),
      );
    }
    if (checks.every((c) => c.ok)) {
      try {
        const exists = await this.resticOf(t).exists();
        checks.push({
          step: "repository",
          ok: exists,
          message: exists
            ? "The repository opens with this machine's key."
            : "There is no repository there any more.",
        });
      } catch (e) {
        checks.push({ step: "repository", ok: false, message: (e as Error).message });
      }
    }
    const ok = checks.every((c) => c.ok);
    this.targets.patch(t.id, { last_error: ok ? null : (checks.find((c) => !c.ok)?.message ?? null) });
    return { ok, checks };
  }

  /** A new recovery key slot; the old one is removed (backups.md section 3). The words are returned once. */
  async replaceRecoveryKey(targetId: string): Promise<string> {
    const t = this.targets.require(targetId);
    const restic = this.resticOf(t);
    const words = newRecoveryKey();
    const id = await restic.keyAdd(words, { host: "recovery", user: "recovery-key" });
    if (t.recoveryKeyId) {
      try {
        await restic.keyRemove(t.recoveryKeyId);
      } catch (e) {
        if (!(e instanceof ApiError && /not found|no key/i.test(String(e.details?.restic ?? "")))) {
          // Don't leave two working recovery keys behind without saying so.
          await restic.keyRemove(id).catch(() => undefined);
          throw e;
        }
      }
    }
    this.targets.patch(t.id, { recovery_key_id: id });
    return words;
  }

  // ===================================================================================== plans

  planView(targetId: string): BackupPlanView {
    const t = this.targets.require(targetId);
    const p = this.targets.plan(targetId);
    return this.toPlanView(t, p);
  }

  private toPlanView(t: TargetRecord, p: PlanRecord): BackupPlanView {
    return {
      targetId: p.targetId,
      enabled: p.enabled,
      schedule: p.schedule,
      retention: p.retention,
      scope: p.scope,
      managed: !this.targets.planEditable(t),
      timeZone: (p.schedule.kind === "daily" ? p.schedule.timeZone : undefined) ?? nodeTimeZone(),
      nextRunAt: p.enabled ? nextDue(p.schedule, this.now()).toISOString() : null,
      updatedBy: p.updatedBy,
      updatedAt: p.updatedAt,
    };
  }

  setPlan(
    input: {
      targetId: string;
      enabled?: boolean | undefined;
      schedule?: backupTools.BackupSchedule | undefined;
      retention?: backupTools.BackupRetention | undefined;
      scope?: backupTools.BackupScope | undefined;
    },
    by: string | null,
  ): BackupPlanView {
    const t = this.targets.require(input.targetId);
    if (!this.targets.planEditable(t))
      throw new ApiError(
        "forbidden",
        `The plan of "${t.name}" is managed by whoever runs this machine${t.managed?.note ? ` (${t.managed.note})` : ""}.`,
        { reason: "managed" },
      );
    const current = this.targets.plan(t.id);
    const next = this.targets.writePlan(
      t.id,
      {
        enabled: input.enabled ?? current.enabled,
        schedule: input.schedule ?? current.schedule,
        retention: input.retention ?? current.retention,
        scope: input.scope ?? current.scope,
      },
      by,
    );
    return this.toPlanView(t, next);
  }

  // ===================================================================================== runs

  listRuns(o: { targetId?: string | undefined; limit: number }): BackupRunView[] {
    const rows = o.targetId
      ? this.d.db.all<RunRow>(
          "select * from backup_runs where target_id = ? order by started_at desc, id desc limit ?",
          [o.targetId, o.limit],
        )
      : this.d.db.all<RunRow>("select * from backup_runs order by started_at desc, id desc limit ?", [
          o.limit,
        ]);
    return rows.map((r) => toRun(r, this.active.get(r.id)));
  }

  getRun(runId: string): BackupRunView {
    const r = this.d.db.get<RunRow>("select * from backup_runs where id = ?", [runId]);
    if (!r) throw new ApiError("not_found", "There is no such backup run.", { runId });
    return toRun(r, this.active.get(r.id));
  }

  /** Starts a run now and answers with it; `wait` resolves when it ends. */
  startRun(
    targetId: string,
    trigger: BackupRunView["trigger"] = "manual",
    attempt = 1,
  ): { run: BackupRunView; wait: Promise<BackupRunView> } {
    const t = this.targets.require(targetId);
    const running = [...this.active.values()].find((a) => a.targetId === targetId);
    if (running)
      throw new ApiError("conflict", `A backup to "${t.name}" is already running.`, {
        reason: "running",
        runId: running.runId,
      });
    const runId = newId("backupRun");
    const startedAt = this.now().toISOString();
    this.d.db.run(
      `insert into backup_runs (id, target_id, node_id, trigger, attempt, started_at, state)
       values (?, ?, ?, ?, ?, ?, 'running')`,
      [runId, targetId, this.d.nodeId, trigger, attempt, startedAt],
    );
    const abort = new AbortController();
    const active: ActiveRun = {
      runId,
      targetId,
      abort,
      progress: {
        step: "databases",
        phase: PHASE_WORDS.databases,
        percent: 0,
        filesDone: 0,
        filesTotal: null,
        bytesDone: 0,
        bytesTotal: null,
        etaSeconds: null,
      },
      done: Promise.resolve(undefined as unknown as BackupRunView),
    };
    this.active.set(runId, active);
    active.done = this.pipeline(t, runId, attempt, active).finally(() => this.active.delete(runId));
    return { run: this.getRun(runId), wait: active.done };
  }

  cancelRun(runId: string): BackupRunView {
    const live = this.active.get(runId);
    if (!live) {
      const run = this.getRun(runId);
      throw new ApiError("conflict", "That backup run isn't running.", {
        reason: "not_running",
        state: run.state,
      });
    }
    live.abort.abort();
    return this.getRun(runId);
  }

  /** Waits for a run of this node to end. */
  async waitRun(runId: string): Promise<BackupRunView> {
    const live = this.active.get(runId);
    if (live) return live.done;
    return this.getRun(runId);
  }

  private setPhase(a: ActiveRun, step: BackupProgressView["step"]): void {
    a.progress = { ...a.progress, step, phase: PHASE_WORDS[step] };
    this.d.db.run("update backup_runs set progress = ? where id = ?", [JSON.stringify(a.progress), a.runId]);
  }

  private async pipeline(
    t: TargetRecord,
    runId: string,
    attempt: number,
    a: ActiveRun,
  ): Promise<BackupRunView> {
    const staging = join(this.d.dataDir, "backup-staging", t.id);
    const signal = a.abort.signal;
    try {
      const plan = this.targets.plan(t.id);
      const restic = this.resticOf(t);
      // A managed target's repository is made by its first run: nobody adds it in the app, where an S3 target's
      // is made (backups.md section 3). Found on a TurnPanel Cloud computer 2026-11-12, whose every run failed
      // with "There is no backup repository at that address". The password is the one the managed file names.
      if (t.kind === "managed" && !(await restic.exists())) {
        await restic.init();
        this.d.log?.info(`Made the backup repository for ${t.name}.`, { target: t.id });
      }
      // Locks a crashed run left behind would stop this one.
      await restic.unlock().catch(() => undefined);
      const { summary, manifest, unreadable, partial } = await this.snapshot({
        restic,
        stagingKey: t.id,
        scope: plan.scope.spaces,
        runId,
        tags: [`run:${runId}`],
        signal,
        onStep: (step) => this.setPhase(a, step),
        onProgress: (p: BackupProgress) => {
          a.progress = {
            step: "uploading",
            phase: PHASE_WORDS.uploading,
            percent: p.percentDone,
            filesDone: p.filesDone,
            filesTotal: p.totalFiles || null,
            bytesDone: p.bytesDone,
            bytesTotal: p.totalBytes || null,
            etaSeconds: p.secondsRemaining,
          };
        },
      });
      const snapshotId = newId("restorePoint");
      const finalManifest = manifest;
      this.d.db.run(
        `insert into backup_snapshots (id, target_id, restic_id, node_id, run_id, at, bytes_added, bytes_total, spaces,
           manifest, status, pinned) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [
          snapshotId,
          t.id,
          summary.snapshotId,
          this.d.nodeId,
          runId,
          manifest.at,
          summary.dataAddedPacked || summary.dataAdded,
          summary.totalBytes,
          JSON.stringify(spacesOf(finalManifest)),
          JSON.stringify(finalManifest),
          partial ? "partial" : "ok",
        ],
      );
      this.d.db.run(
        `update backup_runs set state = ?, finished_at = ?, bytes_added = ?, files = ?, snapshot_id = ?, error = ?,
           progress = null where id = ?`,
        [
          partial ? "partial" : "ok",
          this.now().toISOString(),
          summary.dataAddedPacked || summary.dataAdded,
          summary.totalFiles,
          snapshotId,
          partial ? `${unreadable.length} file${unreadable.length === 1 ? "" : "s"} couldn't be read.` : null,
          runId,
        ],
      );
      this.targets.patch(t.id, { last_ok_at: this.now().toISOString(), last_error: null });

      // 5. Retention and the index, then the checks that are due. A failure here doesn't undo the restore point.
      await this.afterRun(t, restic, a).catch((e: unknown) => {
        this.d.log?.warn(`After the backup to ${t.name}: ${(e as Error).message}`);
        this.targets.patch(t.id, { last_error: (e as Error).message });
      });
      return this.getRun(runId);
    } catch (e) {
      removeView(staging);
      const wasCancelled = signal.aborted || (e instanceof ApiError && e.details?.reason === "cancelled");
      const message = wasCancelled ? "Cancelled." : (e as Error).message || String(e);
      const retry = !wasCancelled && attempt <= RETRY_DELAYS.length;
      const nextRetryAt = retry
        ? new Date(this.now().getTime() + (RETRY_DELAYS[attempt - 1] as number)).toISOString()
        : null;
      this.d.db.run(
        "update backup_runs set state = ?, finished_at = ?, error = ?, progress = null, next_retry_at = ? where id = ?",
        [wasCancelled ? "cancelled" : "failed", this.now().toISOString(), message, nextRetryAt, runId],
      );
      if (!wasCancelled) {
        this.targets.patch(t.id, { last_error: message });
        this.d.log?.warn(`The backup to ${t.name} failed: ${message}`, { target: t.id, run: runId, attempt });
        if (!retry) {
          this.d.notifyAdmins?.({
            title: `Backups to ${t.name} are failing`,
            body: `The backup failed three times in a row: ${message}`,
            route: "/settings/backups",
          });
        }
      }
      return this.getRun(runId);
    }
  }

  /**
   * One snapshot of the organization (backups.md section 6, steps 1 to 4): the layout, the databases copied at one
   * moment, VM data disks, the manifest and restic. Backup runs record it as a restore point; moves (migration.md
   * section 4) take theirs into the move's own repository with their own tags.
   */
  async snapshot(o: {
    restic: ResticRunner;
    /** The staging folder's name under `<data>/backup-staging/`. */
    stagingKey: string;
    scope: "all" | string[];
    runId: string;
    /** Added to `turnpanel`, `org:<id>`, `node:<id>` and the spaces'. */
    tags: string[];
    signal?: AbortSignal;
    onStep?(step: "databases" | "freezing" | "uploading"): void;
    onProgress?(p: BackupProgress): void;
  }): Promise<{ summary: BackupSummary; manifest: BackupManifest; unreadable: string[]; partial: boolean }> {
    const staging = join(this.d.dataDir, "backup-staging", o.stagingKey);
    let keyCopy: string | undefined;
    const org = this.d.organization();
    try {
      const scoped = this.d.spaces().filter((s) => o.scope === "all" || o.scope.includes(s.id));
      const layout = buildLayout({
        dataDir: this.d.dataDir,
        spaces: scoped,
        secretKeyFile: this.d.secretKeyFile,
        srvFolder: this.d.srvFolder,
        shares: this.backedUpShares(),
        now: this.now(),
      });
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(join(staging, "copies"), { recursive: true, mode: 0o700 });
      if (!layout.entries.some((e) => e.as === NODE_KEY_AS) && this.d.nodeSecretKey) {
        // Seen on Flatcar 2026-11-12: a systemd install's key is a credential, not a file, and a full restore on a
        // new machine couldn't re-key without it.
        keyCopy = join(staging, "copies", "node-secret-key");
        writeFileSync(keyCopy, `${this.d.nodeSecretKey().toString("base64")}\n`, { mode: 0o600 });
      }

      // 2. The databases, at one moment.
      o.onStep?.("databases");
      const copied = await copyDatabases(layout.databases, join(staging, "copies"), {
        now: this.clock,
        signal: o.signal,
      });
      if (o.signal?.aborted) throw cancelled();

      // 3. VM data disks.
      o.onStep?.("freezing");
      const items: ViewItem[] = layout.entries.map((e) => ({ source: e.path, as: e.as, kind: e.kind }));
      if (keyCopy) items.push({ source: keyCopy, as: NODE_KEY_AS, kind: "file" });
      const crash = new Set<string>();
      for (const s of layout.spaces) {
        if (s.space.sandbox !== "vm") continue;
        const as = `spaces/${s.space.id}/disks/data.img`;
        const item = items.find((i) => i.as === as);
        if (!item) continue;
        const prepared = await this.prepareDisk(
          s.space.id,
          item.source,
          join(staging, "copies", `${s.space.id}.img`),
        );
        item.source = prepared.source;
        if (prepared.crashConsistent) crash.add(s.space.id);
      }
      for (const c of copied.copies) items.push({ source: c.copy, as: c.as, kind: "file" });

      const manifest: BackupManifest = {
        format: 1,
        runId: o.runId,
        at: this.now().toISOString(),
        nodeId: this.d.nodeId,
        turnpanelVersion: this.d.version,
        organization: org,
        consistentAt: copied.consistentAt,
        org: [...new Set(items.filter((i) => i.as.startsWith("org/")).map((i) => `/${i.as}`))].sort(),
        spaces: layout.spaces.map((s) => ({
          id: s.space.id,
          name: s.space.name,
          kind: s.space.kind,
          sandbox: s.space.sandbox,
          icon: s.space.icon,
          paths: {
            ...Object.fromEntries(Object.entries(s.paths).map(([k, v]) => [k, `/${v}`])),
            ...(s.space.sandbox === "vm" && s.files.includes(`spaces/${s.space.id}/disks/data.img`)
              ? { "/data": { image: `/spaces/${s.space.id}/disks/data.img` } }
              : {}),
          },
          files: s.files.map((f) => `/${f}`),
          bytes: measure([
            ...Object.values(s.hostPaths),
            join(s.space.dir, "space.db"),
            join(s.space.dir, "disks", "data.img"),
          ]),
          crashConsistent: crash.has(s.space.id),
        })),
        databases: copied.copies.map((c) => ({
          path: `/${c.as}`,
          spaceId: c.spaceId,
          bytes: c.bytes,
          sha256: c.sha256,
          quickCheck: c.quickCheck,
          schemaVersion: c.schemaVersion,
        })),
        shares: layout.shares.map((s) => ({ ...s, path: `/shares/${s.spaceId}/${s.shareId}` })),
        excluded: layout.excluded,
        unreadable: copied.failed
          .map((f) => `/${layout.databases.find((d) => d.path === f.source)?.as ?? f.source}`)
          .slice(0, 200),
      };

      // 4. restic.
      o.onStep?.("uploading");
      const view = buildView({
        root: join(staging, "view"),
        items,
        exclude: layout.exclude,
        useBinds: this.d.runner.userNamespace,
        manifest: `${JSON.stringify({ ...manifest, unreadable: manifest.unreadable }, null, 2)}\n`,
      });
      const tags = ["turnpanel", `org:${org.id}`, ...o.tags, `node:${this.d.nodeId}`];
      for (const s of layout.spaces) tags.push(`space:${s.space.id}`);
      const summary = await o.restic.backup({
        paths: view.paths,
        cwd: view.root,
        binds: view.binds,
        tags,
        host: this.d.nodeId,
        excludes: view.excludes,
        ignoreCtime: view.mode === "links",
        ignoreInode: view.mode === "links",
        ...(o.signal ? { signal: o.signal } : {}),
        ...(o.onProgress ? { onProgress: o.onProgress } : {}),
      });
      removeView(staging);
      if (keyCopy) rmSync(keyCopy, { force: true });
      const unreadable = [
        ...manifest.unreadable,
        ...view.unreadable.map((u) => `/${u}`),
        ...summary.errors.map((e) =>
          e.item.startsWith(`${view.root}/`) ? e.item.slice(view.root.length) : e.item,
        ),
      ].slice(0, 200);
      const partial = summary.partial || unreadable.length > 0 || copied.failed.length > 0;
      return { summary, manifest: { ...manifest, unreadable }, unreadable, partial };
    } finally {
      removeView(staging);
      if (keyCopy) rmSync(keyCopy, { force: true });
    }
  }

  /**
   * A VM space's data disk (backups.md section 6, step 3): read as it is when the VM is stopped; when it runs, the
   * guest flushes and, for a disk under 4 GiB, freezes `/data` while the image is copied into the staging folder
   * (the guest's watchdog thaws it after 20 seconds whatever happens here). Otherwise it is read live and marked
   * crash consistent.
   */
  private async prepareDisk(
    spaceId: string,
    image: string,
    copy: string,
  ): Promise<{ source: string; crashConsistent: boolean }> {
    const agent = this.d.agent?.(spaceId);
    if (!agent) return { source: image, crashConsistent: false };
    let caps: string[] = [];
    try {
      caps = (await agent.hello()).capabilities;
    } catch {
      return { source: image, crashConsistent: true };
    }
    const allocated = allocatedBytes(image);
    if (caps.includes("fs.freeze") && agent.freeze && agent.thaw && allocated < FREEZE_LIMIT) {
      const started = Date.now();
      try {
        await agent.freeze({ path: "/data", seconds: FREEZE_SECONDS });
      } catch {
        await agent.sync?.().catch(() => undefined);
        return { source: image, crashConsistent: true };
      }
      try {
        await sparseCopy(image, copy, started + (FREEZE_SECONDS - 1) * 1000);
      } catch {
        rmSync(copy, { force: true });
        return { source: image, crashConsistent: true };
      } finally {
        await agent.thaw("/data").catch(() => undefined);
      }
      return { source: copy, crashConsistent: false };
    }
    await agent.sync?.().catch(() => undefined);
    return { source: image, crashConsistent: true };
  }

  private async afterRun(t: TargetRecord, restic: ResticRunner, a: ActiveRun): Promise<void> {
    const fresh = this.targets.require(t.id);
    const plan = this.targets.plan(t.id);
    this.setPhase(a, "retention");
    const pruneDue = !fresh.lastPruneAt || this.now().getTime() - Date.parse(fresh.lastPruneAt) >= 7 * DAY;
    const res = await restic.forget({
      ...plan.retention,
      tags: ["turnpanel"],
      host: this.d.nodeId,
      keepTags: ["pinned"],
      prune: pruneDue,
    });
    this.setPhase(a, "index");
    for (const id of res.removed)
      this.d.db.run("delete from backup_snapshots where target_id = ? and restic_id = ?", [t.id, id]);
    if (pruneDue) this.targets.patch(t.id, { last_prune_at: this.now().toISOString() });
    try {
      const stats = await restic.stats("raw-data");
      this.targets.patch(t.id, { bytes_used: stats.totalSize });
    } catch {
      // The size is shown when it is known.
    }
    this.setPhase(a, "checking");
    await this.runChecks(fresh, restic);
  }

  /**
   * The checks (backups.md section 6, step 6): every day `restic check --read-data-subset=<n>/28`, a different 28th
   * each day, and every week the latest restore point's databases restored into a temporary folder, checked with
   * `PRAGMA integrity_check` and against the manifest's SHA-256. A restore point that passes gets `verified_at`.
   */
  async runChecks(t: TargetRecord, restic: ResticRunner = this.resticOf(t)): Promise<void> {
    const now = this.now();
    if (!t.lastCheckAt || now.getTime() - Date.parse(t.lastCheckAt) >= DAY - 5 * MINUTE) {
      const slice = (t.checkSlice % CHECK_SLICES) + 1;
      const result = await restic.check({ readDataSubset: `${slice}/${CHECK_SLICES}` });
      this.targets.patch(t.id, { last_check_at: now.toISOString(), check_slice: slice % CHECK_SLICES });
      if (!result.ok) {
        const message = `The repository check found problems: ${result.errors.slice(0, 3).join("; ") || "see the server log"}.`;
        this.targets.patch(t.id, { last_error: message });
        this.d.notifyAdmins?.({
          title: `Backups to ${t.name} need attention`,
          body: message,
          route: "/settings/backups",
        });
      }
    }
    if (!t.lastVerifyAt || now.getTime() - Date.parse(t.lastVerifyAt) >= 7 * DAY - 5 * MINUTE) {
      await this.verifyLatest(t, restic);
      this.targets.patch(t.id, { last_verify_at: now.toISOString() });
    }
  }

  /** Restores the latest restore point's databases and checks them; true when it passed. */
  async verifyLatest(t: TargetRecord, restic: ResticRunner = this.resticOf(t)): Promise<boolean> {
    const latest = this.lastGood(t.id);
    if (!latest?.manifest || latest.manifest.databases.length === 0) return false;
    const dir = join(this.d.dataDir, "backup-staging", t.id, "verify");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      await restic.restore(latest.resticId, {
        target: dir,
        include: latest.manifest.databases.map((d) => d.path),
      });
      const problems: string[] = [];
      for (const d of latest.manifest.databases) {
        const file = join(dir, d.path);
        if (!existsSync(file)) {
          problems.push(`${d.path} is missing`);
          continue;
        }
        if ((await sha256(file)) !== d.sha256) problems.push(`${d.path} doesn't match its checksum`);
        const check = integrityCheck(file);
        if (check !== "ok") problems.push(`${d.path}: ${check}`);
      }
      if (problems.length === 0) {
        this.d.db.run("update backup_snapshots set verified_at = ? where id = ?", [
          this.now().toISOString(),
          latest.id,
        ]);
        return true;
      }
      const message = `The weekly check of the restore point of ${latest.at} failed: ${problems.slice(0, 3).join("; ")}.`;
      this.targets.patch(t.id, { last_error: message });
      this.d.notifyAdmins?.({
        title: `Backups to ${t.name} need attention`,
        body: message,
        route: "/settings/backups",
      });
      return false;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ===================================================================================== restore points

  private lastGood(targetId: string): SnapshotRecord | undefined {
    const r = this.d.db.get<SnapshotRow>(
      "select * from backup_snapshots where target_id = ? and node_id = ? and status in ('ok', 'partial') order by at desc limit 1",
      [targetId, this.d.nodeId],
    );
    return r ? toSnapshot(r) : undefined;
  }

  /** One restore point with its manifest (browsing and restoring map a space's paths with it). */
  snapshotRecord(id: string): SnapshotRecord {
    const r = this.d.db.get<SnapshotRow>("select * from backup_snapshots where id = ?", [id]);
    if (!r) throw new ApiError("not_found", "There is no such restore point.", { snapshotId: id });
    return toSnapshot(r);
  }

  /** Index rows with their manifests, newest first; with `spaceId`, only those holding that space. */
  snapshotRecords(o: { targetId?: string | undefined; spaceId?: string | undefined } = {}): SnapshotRecord[] {
    const rows = o.targetId
      ? this.d.db.all<SnapshotRow>("select * from backup_snapshots where target_id = ? order by at desc", [
          o.targetId,
        ])
      : this.d.db.all<SnapshotRow>("select * from backup_snapshots order by at desc");
    const all = rows.map(toSnapshot);
    return o.spaceId ? all.filter((s) => s.spaces.some((x) => x.id === o.spaceId)) : all;
  }

  listSnapshots(o: { targetId?: string | undefined; spaceId?: string | undefined }): RestorePointView[] {
    const out: RestorePointView[] = [];
    for (const s of this.snapshotRecords({ targetId: o.targetId })) {
      const spaces = o.spaceId ? s.spaces.filter((x) => x.id === o.spaceId) : s.spaces;
      if (o.spaceId && spaces.length === 0) continue;
      out.push(snapshotView(s, spaces, this.targetName(s.targetId)));
    }
    return out;
  }

  async pinSnapshot(id: string, pinned: boolean): Promise<RestorePointView> {
    const s = this.snapshotRecord(id);
    if (s.pinned !== pinned) {
      const restic = this.restic(s.targetId);
      const newId = await restic.tag(s.resticId, pinned ? { add: ["pinned"] } : { remove: ["pinned"] });
      this.d.db.run("update backup_snapshots set restic_id = ?, pinned = ? where id = ?", [
        newId,
        pinned ? 1 : 0,
        id,
      ]);
    }
    const now = this.snapshotRecord(id);
    return snapshotView(now, now.spaces, this.targetName(now.targetId));
  }

  private targetName(id: string): string {
    return this.targets.get(id)?.name ?? "";
  }

  /**
   * Rebuilds a target's index from the repository (backups.md section 4): `restic snapshots --json` plus each one's
   * manifest. Restore points already indexed keep their rows; ones the repository no longer has go.
   */
  async rebuildIndex(targetId: string): Promise<number> {
    const t = this.targets.require(targetId);
    const restic = this.resticOf(t);
    const snapshots = await restic.snapshots({ tags: ["turnpanel"] });
    const known = new Map(
      this.d.db
        .all<{ id: string; restic_id: string }>(
          "select id, restic_id from backup_snapshots where target_id = ?",
          [t.id],
        )
        .map((r) => [r.restic_id, r.id]),
    );
    let added = 0;
    for (const s of snapshots) {
      if (known.has(s.id)) {
        known.delete(s.id);
        continue;
      }
      let manifest: BackupManifest | null = null;
      try {
        const { stream, done } = restic.dump(s.id, "/manifest.json");
        const chunks: Buffer[] = [];
        for await (const c of stream) chunks.push(c as Buffer);
        await done;
        manifest = JSON.parse(Buffer.concat(chunks).toString("utf8")) as BackupManifest;
      } catch {
        manifest = null;
      }
      const runId = s.tags.find((x) => x.startsWith("run:"))?.slice(4) ?? manifest?.runId ?? null;
      const nodeId = s.tags.find((x) => x.startsWith("node:"))?.slice(5) ?? s.hostname;
      const status = !manifest
        ? "partial"
        : manifest.unreadable.length > 0 || manifest.databases.some((d) => d.quickCheck !== "ok")
          ? "partial"
          : "ok";
      this.d.db.run(
        `insert or ignore into backup_snapshots (id, target_id, restic_id, node_id, run_id, at, bytes_added, bytes_total,
           spaces, manifest, status, pinned) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId("restorePoint"),
          t.id,
          s.id,
          nodeId,
          runId,
          manifest?.at ?? s.time,
          s.summary?.dataAdded ?? null,
          s.summary?.totalBytesProcessed ?? null,
          JSON.stringify(manifest ? spacesOf(manifest) : []),
          manifest ? JSON.stringify(manifest) : null,
          status,
          s.tags.includes("pinned") ? 1 : 0,
        ],
      );
      added += 1;
    }
    for (const gone of known.values()) this.d.db.run("delete from backup_snapshots where id = ?", [gone]);
    return added;
  }

  // ===================================================================================== the scheduler

  /** Starts the scheduler: the managed target file, catch-up, retries and plans that come due. */
  start(): void {
    if (this.timer) return;
    // Runs this node had going when the server stopped are failed, and retried by the usual rule.
    const stale = this.d.db.all<RunRow>(
      "select * from backup_runs where node_id = ? and state in ('running', 'queued')",
      [this.d.nodeId],
    );
    for (const r of stale) {
      const retry = r.attempt <= RETRY_DELAYS.length;
      this.d.db.run(
        "update backup_runs set state = 'failed', finished_at = ?, error = ?, progress = null, next_retry_at = ? where id = ?",
        [
          this.now().toISOString(),
          "TurnPanel stopped while this backup ran.",
          retry ? this.now().toISOString() : null,
          r.id,
        ],
      );
    }
    // What runs and restores cut short left behind. Never fatal: a folder that can't go stays, and the server starts.
    this.clearLeftovers(join(this.d.dataDir, "backup-staging"));
    this.clearLeftovers(this.runDir);
    const tick = () => {
      this.tick().catch((e: unknown) => this.d.log?.warn(`The backup scheduler: ${(e as Error).message}`));
    };
    this.timer = setInterval(tick, this.d.tickMs ?? MINUTE);
    this.timer.unref();
    tick();
  }

  /**
   * Empties `dir` of what an earlier process left there, entry by entry (the folder stays, so a command starting
   * meanwhile keeps its password file). An entry a plain remove can't take (a restore's staging folder with members'
   * subordinate-uid files) goes through `removeTree` in the background; one that won't go is logged and left.
   */
  private clearLeftovers(dir: string): void {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        this.d.log?.warn(`Couldn't look in ${dir} for what earlier backups left: ${(e as Error).message}`);
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        rmSync(path, { recursive: true, force: true });
      } catch (e) {
        const leave = (err: unknown) =>
          this.d.log?.warn(`Couldn't remove ${path}, left by an earlier backup or restore; it stays there`, {
            error: (err as Error).message,
          });
        if (!this.d.removeTree) {
          leave(e);
          continue;
        }
        this.d.removeTree(path).catch(leave);
      }
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const a of this.active.values()) a.abort.abort();
    await Promise.allSettled([...this.active.values()].map((a) => a.done));
  }

  /** One look at every plan. Returns the runs it started (for tests). */
  async tick(): Promise<string[]> {
    this.managedProblem = this.targets.syncManaged(this.d.managedTargetFile).problem;
    const started: string[] = [];
    const now = this.now();
    for (const t of this.targets.list()) {
      if ([...this.active.values()].some((a) => a.targetId === t.id)) continue;
      const plan = this.targets.plan(t.id);
      const last = this.d.db.get<RunRow>(
        "select * from backup_runs where target_id = ? and node_id = ? order by started_at desc, id desc limit 1",
        [t.id, this.d.nodeId],
      );
      if (last?.state === "failed" && last.next_retry_at) {
        if (Date.parse(last.next_retry_at) <= now.getTime()) {
          this.d.db.run("update backup_runs set next_retry_at = null where id = ?", [last.id]);
          started.push(this.startRun(t.id, "retry", last.attempt + 1).run.id);
        }
        continue;
      }
      if (!plan.enabled) continue;
      const due = isDue(plan.schedule, {
        now,
        lastRunAt: last ? new Date(last.started_at) : null,
        since: new Date(t.createdAt),
      });
      if (due.due) started.push(this.startRun(t.id, due.catchUp ? "catch_up" : "schedule").run.id);
    }
    return started;
  }

  // ===================================================================================== health

  /**
   * `workspace.backups` for one target (backups.md section 6, step 5): `pass` while the newest good restore point is
   * younger than twice the schedule's interval, `warn` up to four times, `critical` beyond.
   */
  targetHealth(t: TargetRecord): { status: HealthStatus; detail: string } {
    const plan = this.targets.plan(t.id);
    if (!plan.enabled) return { status: "info", detail: `Backups to ${t.name} are off.` };
    const interval = intervalMs(plan.schedule);
    const last = this.lastGood(t.id);
    const now = this.now().getTime();
    const age = now - Date.parse(last?.at ?? t.createdAt);
    if (!last && age < 2 * interval)
      return { status: "info", detail: `The first backup to ${t.name} hasn't run yet.` };
    const when = last
      ? `The newest restore point in ${t.name} is from ${last.at}`
      : `Nothing has been backed up to ${t.name} yet`;
    const why = t.lastError ? ` The last attempt said: ${t.lastError}` : "";
    if (age < 2 * interval) return { status: "pass", detail: `${when}.` };
    if (age < 4 * interval) return { status: "warn", detail: `${when}, later than planned.${why}` };
    return { status: "critical", detail: `${when}. Backups have stopped working.${why}` };
  }

  /** What `workspace.backups` reports for the whole organization (health.md). */
  healthFacts(): {
    targets: { id: string; name: string; status: HealthStatus; detail: string }[];
    problem: string | null;
  } {
    return {
      targets: this.targets.list().map((t) => ({ id: t.id, name: t.name, ...this.targetHealth(t) })),
      problem: this.managedProblem,
    };
  }

  /** For `turnpanel status --json` (cli.md section 3). */
  statusSummary(): {
    targets: {
      id: string;
      kind: "s3" | "managed";
      lastRun: { at: string; state: BackupRunView["state"]; snapshotId?: string } | null;
      lastOkAt: string | null;
    }[];
  } {
    return {
      targets: this.targets.list().map((t) => {
        const last = this.d.db.get<RunRow>(
          "select * from backup_runs where target_id = ? and node_id = ? order by started_at desc, id desc limit 1",
          [t.id, this.d.nodeId],
        );
        return {
          id: t.id,
          kind: t.kind,
          lastRun: last
            ? {
                at: last.started_at,
                state: last.state,
                ...(last.snapshot_id ? { snapshotId: last.snapshot_id } : {}),
              }
            : null,
          lastOkAt: t.lastOkAt,
        };
      }),
    };
  }

  // ===================================================================================== shared folders

  /** Shared host folders of this node's spaces whose "Back up this folder" is on. */
  private backedUpShares(): LayoutShare[] {
    const store = this.d.shareStore;
    if (!store) return [];
    const out: LayoutShare[] = [];
    for (const space of this.d.spaces()) {
      if (space.sandbox === "host") continue;
      try {
        for (const f of store.list(space.id))
          if (f.backup) out.push({ spaceId: space.id, shareId: f.id, name: f.mountName, path: f.hostPath });
      } catch {
        // A space whose database can't be read now is backed up without its shares.
      }
    }
    return out;
  }

  listShares(spaceId: string): { shareId: string; backup: boolean; name: string; hostPath: string }[] {
    return (this.d.shareStore?.list(spaceId) ?? []).map((f) => ({
      shareId: f.id,
      backup: f.backup,
      name: f.mountName,
      hostPath: f.hostPath,
    }));
  }

  setShare(
    spaceId: string,
    shareId: string,
    backup: boolean,
  ): {
    shareId: string;
    backup: boolean;
    name: string;
    hostPath: string;
  } {
    const found = this.listShares(spaceId).find((f) => f.shareId === shareId);
    if (!found) throw new ApiError("not_found", "That space has no such shared folder.", { shareId });
    this.d.shareStore?.setBackup(spaceId, shareId, backup);
    return { ...found, backup };
  }

  /** `turnpanel backup paths --json` (backups.md section 4), for every space this node is home to. */
  paths(): backupTools.BackupPathsView {
    return pathsView(
      buildLayout({
        dataDir: this.d.dataDir,
        spaces: this.d.spaces(),
        secretKeyFile: this.d.secretKeyFile,
        srvFolder: this.d.srvFolder,
        shares: this.backedUpShares(),
        now: this.now(),
      }),
    );
  }
}

/** Where a restore point keeps the node secret key (backups.md §4). */
const NODE_KEY_AS = "org/.node-secret-key";

const PHASE_WORDS: Record<BackupProgressView["step"], string> = {
  databases: "Copying databases",
  freezing: "Holding VM disks still",
  uploading: "Reading files",
  retention: "Applying retention",
  index: "Updating the list of restore points",
  checking: "Checking",
};

/** The node's own time zone, which a daily time is in unless the schedule names one. */
export function nodeTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** What a restore point couldn't read, as a space's own paths where they are a space's. */
function readableNames(m: BackupManifest): string[] {
  return m.unreadable.map((p) => {
    for (const s of m.spaces) {
      const own = spacePathFor(s, p);
      if (own) return own;
    }
    return p;
  });
}

function cancelled(): ApiError {
  return new ApiError("conflict", "The backup was cancelled.", { reason: "cancelled" });
}

function spacesOf(m: BackupManifest): RestorePointView["spaces"] {
  return m.spaces.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    sandbox: s.sandbox,
    icon: s.icon,
    bytes: s.bytes,
  }));
}

function snapshotView(
  s: SnapshotRecord,
  spaces: RestorePointView["spaces"],
  targetName: string,
): RestorePointView {
  return {
    id: s.id,
    targetId: s.targetId,
    targetName,
    resticId: s.resticId,
    nodeId: s.nodeId,
    at: s.at,
    bytesAdded: s.bytesAdded ?? 0,
    bytesTotal: s.bytesTotal ?? 0,
    spaces,
    status: s.status,
    verifiedAt: s.verifiedAt,
    pinned: s.pinned,
  };
}

function allocatedBytes(path: string): number {
  try {
    const st = statSync(path);
    return st.blocks ? st.blocks * 512 : st.size;
  } catch {
    return 0;
  }
}

/** The bytes the given files and folders hold (allocated, so a sparse disk counts what it uses). */
function measure(paths: string[]): number {
  let total = 0;
  const walk = (p: string) => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = readdirSync(p);
      } catch {
        return;
      }
      for (const n of names) walk(join(p, n));
    } else if (st.isFile()) total += st.blocks ? st.blocks * 512 : st.size;
  };
  for (const p of paths) walk(p);
  return total;
}

/** Copies a sparse file, leaving holes for all-zero chunks, and gives up past `deadline` (ms since the epoch). */
export async function sparseCopy(
  from: string,
  to: string,
  deadline = Number.POSITIVE_INFINITY,
): Promise<void> {
  const CHUNK = 1024 * 1024;
  const src = await open(from, "r");
  const dst = await open(to, "w", 0o600);
  try {
    const size = (await src.stat()).size;
    // Pre-size the sparse destination before positional writes (including on APFS).
    await dst.truncate(size);
    const buf = Buffer.alloc(CHUNK);
    for (let pos = 0; pos < size; pos += CHUNK) {
      if (Date.now() > deadline) throw new Error("The disk copy took longer than the freeze allows.");
      const { bytesRead } = await src.read(buf, 0, CHUNK, pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      if (chunk.some((b) => b !== 0)) await dst.write(chunk, 0, bytesRead, pos);
    }
    await dst.truncate(size);
  } finally {
    await src.close();
    await dst.close();
  }
}
