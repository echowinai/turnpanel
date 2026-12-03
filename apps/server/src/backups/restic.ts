import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { ApiError } from "@turnpanel/api";

/**
 * restic, the backup engine (docs/specs/backups.md section 2). This module is the only code that starts restic.
 *
 * Every command gets the repository and its credentials through the environment only: `RESTIC_REPOSITORY`,
 * `RESTIC_PASSWORD_FILE` (a file made with mode 0600 in `<data>/run/backups/` for that one command and deleted when it
 * ends), and for S3 `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and `AWS_DEFAULT_REGION`. Nothing
 * secret is ever on a command line or in a log line. Output is restic's `--json`, parsed here; restic's exit codes
 * become `ApiError`s (see `resticError`).
 *
 * The types other modules rely on, kept stable (browse, download and restore import them):
 *
 * - `ResticRepository`: where a repository is and what opens it.
 * - `ResticSpawner`: how a restic process is started. `NodeResticSpawner` runs the real binary, through
 *   `turnpanel-sandbox userns` on Linux when the helper can make user namespaces (so every member's files are read
 *   and restored with their owners); tests pass a fake that answers from fixtures.
 * - `ResticRunner`: one repository's commands: `init`, `exists`, `backup`, `snapshots`, `ls`, `dump`, `restore`, `forget`,
 *   `prune`, `check`, `keyAdd`, `keyList`, `keyRemove`, `stats`, `tag`, `unlock`.
 * - `Snapshot`, `LsEntry`, `RestoreOptions`, `RestoreSummary`, `BackupOptions`, `BackupSummary`, `BackupProgress`,
 *   `ForgetPolicy`, `ForgetResult`, `CheckResult`, `StatsResult`, `ResticKey`, `Bind`.
 *
 * Paths inside a snapshot are the restore point's layout (backups.md section 4, `layout.ts`): `/manifest.json`,
 * `/org/...`, `/spaces/<spaceId>/...`, `/shares/<spaceId>/<shareId>/...`.
 */

/** A repository and what opens it. */
export interface ResticRepository {
  /** `RESTIC_REPOSITORY`: `s3:https://<endpoint>/<bucket>/<prefix>/turnpanel/<organizationId>`, or a local folder. */
  repository: string;
  /** The repository password, or a recovery key's words. Only ever written to a 0600 file for one command. */
  password?: string;
  /**
   * Instead of `password`: a 0600 file that already holds it (`BackupsStore.repositoryEnv`'s
   * `RESTIC_PASSWORD_FILE`). It is used as it is and left in place.
   */
  passwordFile?: string;
  s3?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    region?: string;
    /** `-o s3.bucket-lookup=path`, for stores that don't serve buckets as host names. */
    pathStyle?: boolean;
  };
}

/**
 * A repository from the environment `BackupsStore.repositoryEnv` hands out (and setup's restore builds):
 * `RESTIC_REPOSITORY`, `RESTIC_PASSWORD_FILE` and the `AWS_*` keys. `pathStyle` is restic's
 * `-o s3.bucket-lookup=path`, which isn't part of the environment.
 */
export function repositoryFromEnv(
  env: Record<string, string>,
  opts: { pathStyle?: boolean } = {},
): ResticRepository {
  const repository = env.RESTIC_REPOSITORY;
  const passwordFile = env.RESTIC_PASSWORD_FILE;
  if (!repository || !passwordFile)
    throw new ApiError(
      "internal",
      "A repository environment needs RESTIC_REPOSITORY and RESTIC_PASSWORD_FILE.",
    );
  const key = env.AWS_ACCESS_KEY_ID;
  const secret = env.AWS_SECRET_ACCESS_KEY;
  return {
    repository,
    passwordFile,
    ...(key && secret
      ? {
          s3: {
            accessKeyId: key,
            secretAccessKey: secret,
            ...(env.AWS_SESSION_TOKEN ? { sessionToken: env.AWS_SESSION_TOKEN } : {}),
            ...(env.AWS_DEFAULT_REGION ? { region: env.AWS_DEFAULT_REGION } : {}),
            pathStyle: opts.pathStyle === true,
          },
        }
      : {}),
  };
}

/** A folder or file bind-mounted at `target` while the command runs (user-namespace mode only). */
export interface Bind {
  source: string;
  target: string;
}

/** What the runner is asked to start. `args` are restic's own, without the program. */
export interface ResticSpawn {
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  binds?: Bind[];
}

/** A started restic process. */
export interface ResticChild {
  stdout: Readable;
  stderr: Readable;
  /** Resolves when it ended; never rejects. `code` is null when a signal ended it. */
  exited: Promise<{ code: number | null; signal: string | null }>;
  kill(signal?: NodeJS.Signals): void;
}

export interface ResticSpawner {
  /**
   * True when commands run as root of the service account's user namespace (Linux, `turnpanel-sandbox userns`):
   * every member's files can be read and restored with their owners, and `binds` work. False runs restic as the
   * server's own user, and `binds` are refused.
   */
  readonly userNamespace: boolean;
  spawn(spec: ResticSpawn): ResticChild;
}

/** One restore point as restic lists it (`restic snapshots --json`). */
export interface Snapshot {
  /** The full id (64 hex characters). */
  id: string;
  shortId: string;
  time: string;
  hostname: string;
  tags: string[];
  paths: string[];
  /** The id before `tag` rewrote it, when it did. */
  original?: string;
  summary?: {
    filesNew: number;
    filesChanged: number;
    filesUnmodified: number;
    dataAdded: number;
    totalFilesProcessed: number;
    totalBytesProcessed: number;
  };
}

/** One entry of `restic ls --json`. Paths are absolute in the snapshot (`/spaces/<id>/space/notes.md`). */
export interface LsEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "dev" | "chardev" | "fifo" | "socket" | "irregular";
  path: string;
  size: number;
  /** Permission bits and the file type bits, as restic stores them (Go's os.FileMode). */
  mode: number;
  /** `-rw-r--r--` and the like. */
  permissions: string;
  mtime: string;
  uid: number;
  gid: number;
  linkTarget?: string;
}

/**
 * An `ls` entry as browsing and restoring read it (`apps/server/src/backups/browse.ts`): the kinds a person can open,
 * everything else `other`. `toResticNode` makes one from an `LsEntry`.
 */
export interface ResticNode {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: string;
  mode: number;
  /** The entry's path inside the snapshot, absolute. */
  path: string;
}

export function toResticNode(e: LsEntry): ResticNode {
  const type = e.type === "file" || e.type === "dir" || e.type === "symlink" ? e.type : "other";
  return { name: e.name, type, size: e.size, mtime: e.mtime, mode: e.mode, path: e.path };
}

/** A snapshot as `restic snapshots --json` writes it, for code that reads restic's own field names (setup's restore). */
export interface ResticSnapshot {
  id: string;
  short_id?: string;
  time: string;
  paths: string[];
  tags?: string[];
  hostname?: string;
}

export function toResticSnapshot(s: Snapshot): ResticSnapshot {
  return { id: s.id, short_id: s.shortId, time: s.time, paths: s.paths, tags: s.tags, hostname: s.hostname };
}

/** `restic restore` (backups.md section 7). */
export interface RestoreOptions {
  /** The folder restored into. Paths inside it keep their snapshot layout (`<target>/spaces/<id>/space/...`). */
  target: string;
  /** Snapshot paths to restore, absolute in the snapshot; everything when left out. */
  include?: string[];
  exclude?: string[];
  /** Restore holes in sparse files as holes (data disk images). Default true. */
  sparse?: boolean;
  /** Read every restored file back and compare it. */
  verify?: boolean;
  /** Default "always": the target is a fresh temporary folder. */
  overwrite?: "always" | "if-changed" | "if-newer" | "never";
  /** `--delete`: remove what the target has and the snapshot doesn't (a move's catch-up, migration.md section 4). */
  delete?: boolean;
  /** `--no-lock`: the repository is read-only to this side (a move's `direct` transport, section 4.1). */
  noLock?: boolean;
  binds?: Bind[];
  cwd?: string;
  onProgress?(progress: RestoreProgress): void;
  signal?: AbortSignal;
}

/**
 * restic's restore status: `bytesSkipped` is what `--overwrite if-changed` found already in place, so restored plus
 * skipped out of `totalBytes` is how far along the restore is (a move's catch-up skips most of it).
 */
export interface RestoreProgress {
  percentDone: number;
  filesRestored: number;
  bytesRestored: number;
  bytesSkipped: number;
  totalFiles: number;
  totalBytes: number;
}

export interface RestoreSummary {
  filesRestored: number;
  filesSkipped: number;
  bytesRestored: number;
  totalFiles: number;
  totalBytes: number;
}

export interface BackupProgress {
  percentDone: number;
  totalFiles: number;
  filesDone: number;
  totalBytes: number;
  bytesDone: number;
  secondsElapsed: number;
  secondsRemaining: number | null;
  currentFiles: string[];
}

export interface BackupOptions {
  /** What to back up, relative to `cwd` (the run's view folder), so the snapshot holds them at its root. */
  paths: string[];
  cwd: string;
  binds?: Bind[];
  tags: string[];
  /** `--host`: the node id, so retention and parents go per node. */
  host: string;
  excludes?: string[];
  /** Files reached through hard links get a new ctime every run; don't take that for a change. */
  ignoreCtime?: boolean;
  /** Copies get a new inode every run. */
  ignoreInode?: boolean;
  onProgress?(progress: BackupProgress): void;
  signal?: AbortSignal;
}

export interface BackupSummary {
  snapshotId: string;
  filesNew: number;
  filesChanged: number;
  filesUnmodified: number;
  /** Bytes this run added to the repository, before compression. */
  dataAdded: number;
  /** Bytes it added after compression, as they are stored. */
  dataAddedPacked: number;
  totalFiles: number;
  totalBytes: number;
  seconds: number;
  /** restic's exit status 3: some files couldn't be read, and the snapshot was made without them. */
  partial: boolean;
  /** What couldn't be read, with restic's reason. */
  errors: { item: string; during: string; message: string }[];
}

/** `restic forget` with TurnPanel's retention (backups.md section 5). */
export interface ForgetPolicy {
  daily: number;
  weekly: number;
  monthly: number;
  /** Only snapshots with every one of these tags are considered (`turnpanel`). */
  tags: string[];
  /** Only this node's snapshots. */
  host?: string;
  /** Snapshots with any of these tags are always kept (`pinned`). */
  keepTags?: string[];
  prune?: boolean;
  dryRun?: boolean;
}

export interface ForgetResult {
  kept: string[];
  removed: string[];
}

export interface CheckResult {
  ok: boolean;
  errors: string[];
  suggestRepairIndex: boolean;
  suggestPrune: boolean;
}

export interface StatsResult {
  totalSize: number;
  totalFileCount: number;
  snapshotsCount: number;
  totalUncompressedSize?: number;
  compressionRatio?: number;
}

export interface ResticKey {
  id: string;
  current: boolean;
  userName: string;
  hostName: string;
  created: string;
}

export interface ResticOptions {
  repo: ResticRepository;
  runner: ResticSpawner;
  /** The server's own environment that programs may see (PATH, HOME, ...); never the server's settings. */
  baseEnv: Record<string, string>;
  /** `<data>/run/backups`, where each command's password file is made. */
  runDir: string;
  /** restic's cache, `<data>/cache/restic`. Left out of backups with every cache. */
  cacheDir: string;
}

/** How long a lock left by a crashed run is waited for before a command gives up. */
const RETRY_LOCK = "2m";

export class ResticRunner {
  constructor(private readonly o: ResticOptions) {}

  /** Makes the repository. `conflict` when one is already there. */
  async init(): Promise<{ id: string }> {
    const lines = await this.json(["init"], { what: "making the repository" });
    const done = lines.find((l) => l.message_type === "initialized");
    return { id: String(done?.id ?? "") };
  }

  /** Whether a repository is at the address, opened with this password. `forbidden` for a wrong password. */
  async exists(): Promise<boolean> {
    try {
      await this.text(["cat", "config"], { what: "opening the repository", noLock: true });
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.details?.reason === "no_repository") return false;
      throw e;
    }
  }

  async backup(opts: BackupOptions): Promise<BackupSummary> {
    const args = ["backup", "--host", opts.host, "--retry-lock", RETRY_LOCK];
    for (const t of opts.tags) args.push("--tag", t);
    for (const x of opts.excludes ?? []) args.push("--exclude", x);
    if (opts.ignoreCtime) args.push("--ignore-ctime");
    if (opts.ignoreInode) args.push("--ignore-inode");
    args.push("--", ...opts.paths);
    let summary: Record<string, unknown> | undefined;
    const errors: BackupSummary["errors"] = [];
    const { code } = await this.exec(args, {
      what: "backing up",
      cwd: opts.cwd,
      ...(opts.binds ? { binds: opts.binds } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      okCodes: [0, 3],
      onLine: (msg) => {
        if (msg.message_type === "status") opts.onProgress?.(toProgress(msg));
        else if (msg.message_type === "summary") summary = msg;
        else if (msg.message_type === "error") {
          const err = msg.error as { message?: string } | undefined;
          errors.push({
            item: String(msg.item ?? ""),
            during: String(msg.during ?? ""),
            message: String(err?.message ?? msg.message ?? ""),
          });
        }
      },
    });
    if (!summary?.snapshot_id) {
      throw new ApiError("unavailable", "restic finished the backup without making a restore point.", {
        reason: "no_snapshot",
      });
    }
    return {
      snapshotId: String(summary.snapshot_id),
      filesNew: num(summary.files_new),
      filesChanged: num(summary.files_changed),
      filesUnmodified: num(summary.files_unmodified),
      dataAdded: num(summary.data_added),
      dataAddedPacked: num(summary.data_added_packed),
      totalFiles: num(summary.total_files_processed),
      totalBytes: num(summary.total_bytes_processed),
      seconds: num(summary.total_duration),
      partial: code === 3,
      errors,
    };
  }

  /** Restore points, oldest first, as restic orders them. */
  async snapshots(filter: { tags?: string[]; host?: string; ids?: string[] } = {}): Promise<Snapshot[]> {
    const args = ["snapshots"];
    if (filter.tags?.length) args.push("--tag", filter.tags.join(","));
    if (filter.host) args.push("--host", filter.host);
    if (filter.ids?.length) args.push("--", ...filter.ids);
    const out = await this.text(args, { what: "listing restore points", noLock: true });
    const list = parseJson(out, "restic snapshots") as Record<string, unknown>[] | null;
    return (list ?? []).map(toSnapshot);
  }

  /**
   * The entries under `path` in a snapshot (the folder's own entry first, as restic lists it). Without `recursive`,
   * only the folder's direct children.
   */
  async ls(snapshotId: string, path = "/", opts: { recursive?: boolean } = {}): Promise<LsEntry[]> {
    const args = ["ls", snapshotId];
    if (opts.recursive) args.push("--recursive");
    args.push("--", path);
    const entries: LsEntry[] = [];
    await this.exec(args, {
      what: "listing files",
      noLock: true,
      onLine: (msg) => {
        if (msg.message_type === "node" || (msg.struct_type === "node" && !msg.message_type)) {
          entries.push(toLsEntry(msg));
        }
      },
    });
    return entries;
  }

  /**
   * One file's bytes, or a folder as an archive (`zip` or `tar`), streamed as restic writes them. `done` rejects with
   * the ApiError when restic fails; the stream then ends early.
   */
  dump(
    snapshotId: string,
    path: string,
    opts: { archive?: "zip" | "tar"; signal?: AbortSignal } = {},
  ): { stream: Readable; done: Promise<void> } {
    const args = ["dump"];
    if (opts.archive) args.push("--archive", opts.archive);
    args.push("--", snapshotId, path);
    const out = new PassThrough();
    const done = this.exec(args, {
      what: "reading a file from the restore point",
      noLock: true,
      json: false,
      stdout: out,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }).then(() => undefined);
    done.catch((e: unknown) => out.destroy(e instanceof Error ? e : new Error(String(e))));
    return { stream: out, done };
  }

  async restore(snapshotId: string, opts: RestoreOptions): Promise<RestoreSummary> {
    const args = ["restore", snapshotId, "--target", opts.target];
    if (!opts.noLock) args.push("--retry-lock", RETRY_LOCK);
    if (opts.sparse !== false) args.push("--sparse");
    if (opts.verify) args.push("--verify");
    if (opts.overwrite) args.push("--overwrite", opts.overwrite);
    if (opts.delete) args.push("--delete");
    for (const i of opts.include ?? []) args.push("--include", i);
    for (const x of opts.exclude ?? []) args.push("--exclude", x);
    let summary: Record<string, unknown> | undefined;
    await this.exec(args, {
      what: "restoring",
      ...(opts.noLock ? { noLock: true } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.binds ? { binds: opts.binds } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      onLine: (msg) => {
        if (msg.message_type === "status")
          opts.onProgress?.({
            percentDone: num(msg.percent_done),
            filesRestored: num(msg.files_restored),
            bytesRestored: num(msg.bytes_restored),
            bytesSkipped: num(msg.bytes_skipped),
            totalFiles: num(msg.total_files),
            totalBytes: num(msg.total_bytes),
          });
        else if (msg.message_type === "summary") summary = msg;
      },
    });
    return {
      filesRestored: num(summary?.files_restored),
      filesSkipped: num(summary?.files_skipped),
      bytesRestored: num(summary?.bytes_restored),
      totalFiles: num(summary?.total_files),
      totalBytes: num(summary?.total_bytes),
    };
  }

  /** The retention arguments are `forgetArgs`, so they are tested on their own. */
  async forget(policy: ForgetPolicy): Promise<ForgetResult> {
    const out = await this.text(forgetArgs(policy), { what: "applying retention" });
    // With --prune restic prints the pruning report after the JSON; the JSON is the first line.
    const first = out.split("\n").find((l) => l.trim().startsWith("["));
    const groups = (first ? parseJson(first, "restic forget") : []) as {
      keep?: { id: string }[] | null;
      remove?: { id: string }[] | null;
    }[];
    const kept: string[] = [];
    const removed: string[] = [];
    for (const g of groups ?? []) {
      for (const s of g.keep ?? []) kept.push(s.id);
      for (const s of g.remove ?? []) removed.push(s.id);
    }
    return { kept, removed };
  }

  async prune(): Promise<void> {
    await this.text(["prune", "--retry-lock", RETRY_LOCK], { what: "pruning", json: false });
  }

  /** `restic check`, reading `readDataSubset` of the data (`3/28`) when given. A damaged repository is `ok: false`. */
  async check(opts: { readDataSubset?: string } = {}): Promise<CheckResult> {
    const args = ["check", "--retry-lock", RETRY_LOCK];
    if (opts.readDataSubset) args.push(`--read-data-subset=${opts.readDataSubset}`);
    const errors: string[] = [];
    let summary: Record<string, unknown> | undefined;
    const { code } = await this.exec(args, {
      what: "checking the repository",
      okCodes: [0, 1],
      onLine: (msg) => {
        if (msg.message_type === "summary") summary = msg;
        else if (msg.message_type === "error") {
          const err = msg.error as { message?: string } | undefined;
          errors.push(String(err?.message ?? msg.message ?? "an error"));
        }
      },
    });
    const numErrors = num(summary?.num_errors);
    if (code === 1 && !summary) {
      throw new ApiError("unavailable", "restic couldn't check the repository.", { reason: "check_failed" });
    }
    return {
      ok: code === 0 && numErrors === 0,
      errors,
      suggestRepairIndex: summary?.suggest_repair_index === true,
      suggestPrune: summary?.suggest_prune === true,
    };
  }

  /** Adds a key slot that opens the repository with `newPassword`. Returns the new key's id. */
  async keyAdd(newPassword: string, opts: { host?: string; user?: string } = {}): Promise<string> {
    const file = this.passwordFile(newPassword);
    try {
      const args = ["key", "add", "--new-password-file", file];
      if (opts.host) args.push("--host", opts.host);
      if (opts.user) args.push("--user", opts.user);
      const out = await this.text(args, { what: "adding a key", json: false });
      const id = /saved new key with ID ([0-9a-f]{64})/.exec(out)?.[1];
      if (!id) throw new ApiError("unavailable", "restic added a key but didn't say its id.");
      return id;
    } finally {
      rmSync(file, { force: true });
    }
  }

  async keyList(): Promise<ResticKey[]> {
    const out = await this.text(["key", "list"], { what: "listing keys", noLock: true });
    return ((parseJson(out, "restic key list") ?? []) as Record<string, unknown>[]).map((k) => ({
      id: String(k.id),
      current: k.current === true,
      userName: String(k.userName ?? ""),
      hostName: String(k.hostName ?? ""),
      created: String(k.created ?? ""),
    }));
  }

  /** Removes a key slot. restic refuses to remove the slot this command opened with. */
  async keyRemove(id: string): Promise<void> {
    await this.text(["key", "remove", id], { what: "removing a key", json: false });
  }

  async stats(mode: "restore-size" | "raw-data" = "raw-data"): Promise<StatsResult> {
    const out = await this.text(["stats", "--mode", mode], {
      what: "measuring the repository",
      noLock: true,
    });
    const s = (parseJson(out, "restic stats") ?? {}) as Record<string, unknown>;
    return {
      totalSize: num(s.total_size),
      totalFileCount: num(s.total_file_count),
      snapshotsCount: num(s.snapshots_count),
      ...(s.total_uncompressed_size !== undefined
        ? { totalUncompressedSize: num(s.total_uncompressed_size) }
        : {}),
      ...(s.compression_ratio !== undefined ? { compressionRatio: num(s.compression_ratio) } : {}),
    };
  }

  /** Changes a snapshot's tags. restic writes it again under a new id, which is returned. */
  async tag(snapshotId: string, change: { add?: string[]; remove?: string[] }): Promise<string> {
    const args = ["tag", "--retry-lock", RETRY_LOCK];
    if (change.add?.length) args.push("--add", change.add.join(","));
    if (change.remove?.length) args.push("--remove", change.remove.join(","));
    args.push("--", snapshotId);
    const lines = await this.json(args, { what: "changing tags" });
    const changed = lines.find((l) => l.message_type === "changed");
    return changed ? String(changed.new_snapshot_id) : snapshotId;
  }

  /** Removes locks left by a process that died (only stale ones). */
  async unlock(): Promise<void> {
    await this.text(["unlock"], { what: "removing stale locks", json: false });
  }

  // -----------------------------------------------------------------------------------------------

  private passwordFile(password: string): string {
    mkdirSync(this.o.runDir, { recursive: true, mode: 0o700 });
    const file = join(this.o.runDir, `${randomBytes(12).toString("hex")}.pw`);
    writeFileSync(file, password, { mode: 0o600, flag: "wx" });
    return file;
  }

  /** The environment of one command, with the repository and credentials and nothing else secret. */
  private env(passwordFile: string): Record<string, string> {
    const r = this.o.repo;
    const env: Record<string, string> = {
      ...resticRuntimeEnv(),
      ...this.o.baseEnv,
      RESTIC_REPOSITORY: r.repository,
      RESTIC_PASSWORD_FILE: passwordFile,
      RESTIC_CACHE_DIR: this.o.cacheDir,
      // Progress lines at most every two seconds: enough for the Backups page.
      RESTIC_PROGRESS_FPS: "0.5",
    };
    if (r.s3) {
      env.AWS_ACCESS_KEY_ID = r.s3.accessKeyId;
      env.AWS_SECRET_ACCESS_KEY = r.s3.secretAccessKey;
      if (r.s3.sessionToken) env.AWS_SESSION_TOKEN = r.s3.sessionToken;
      env.AWS_DEFAULT_REGION = r.s3.region || "us-east-1";
    }
    return env;
  }

  private globalArgs(opts: { json: boolean; noLock?: boolean }): string[] {
    const args: string[] = [];
    if (opts.json) args.push("--json");
    // Reading never waits for, or blocks, a run that holds the repository's lock.
    if (opts.noLock) args.push("--no-lock");
    if (this.o.repo.s3?.pathStyle) args.push("-o", "s3.bucket-lookup=path");
    return args;
  }

  private async json(args: string[], opts: { what: string }): Promise<Record<string, unknown>[]> {
    const lines: Record<string, unknown>[] = [];
    await this.exec(args, { ...opts, onLine: (l) => lines.push(l) });
    return lines;
  }

  private async text(
    args: string[],
    opts: { what: string; json?: boolean; noLock?: boolean },
  ): Promise<string> {
    const chunks: Buffer[] = [];
    const sink = new PassThrough();
    sink.on("data", (c: Buffer) => chunks.push(c));
    await this.exec(args, { ...opts, stdout: sink });
    return Buffer.concat(chunks).toString("utf8");
  }

  /**
   * Runs one command. `onLine` gets each JSON line of stdout; `stdout` gets the raw bytes instead. Exit codes other
   * than `okCodes` (default 0) throw `resticError`.
   */
  private exec(
    args: string[],
    opts: {
      what: string;
      json?: boolean;
      noLock?: boolean;
      cwd?: string;
      binds?: Bind[];
      signal?: AbortSignal;
      okCodes?: number[];
      onLine?(msg: Record<string, unknown>): void;
      stdout?: NodeJS.WritableStream;
    },
  ): Promise<{ code: number }> {
    if (opts.binds?.length && !this.o.runner.userNamespace) {
      throw new Error("Binds need the user-namespace helper; build the view with links instead.");
    }
    if (opts.signal?.aborted) return Promise.reject(cancelled());
    const json = opts.json !== false;
    const given = this.o.repo.passwordFile;
    if (!given && this.o.repo.password === undefined) {
      return Promise.reject(new ApiError("internal", "A repository needs a password or a password file."));
    }
    const file = given ?? this.passwordFile(this.o.repo.password as string);
    const child = this.o.runner.spawn({
      args: [...this.globalArgs({ json, noLock: opts.noLock === true }), ...args],
      env: this.env(file),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.binds?.length ? { binds: opts.binds } : {}),
    });
    const onAbort = () => child.kill("SIGINT");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      // Enough to say what went wrong; restic's own messages never hold the password or the keys.
      if (stderr.length < 64 * 1024) stderr += c.toString("utf8");
    });
    if (opts.stdout) {
      child.stdout.pipe(opts.stdout as NodeJS.WritableStream, { end: true });
    } else {
      let pending = "";
      child.stdout.on("data", (c: Buffer) => {
        pending += c.toString("utf8");
        let nl = pending.indexOf("\n");
        while (nl >= 0) {
          const line = pending.slice(0, nl).trim();
          pending = pending.slice(nl + 1);
          if (line.startsWith("{")) {
            const msg = safeParse(line);
            if (msg) opts.onLine?.(msg);
          }
          nl = pending.indexOf("\n");
        }
      });
      child.stdout.on("end", () => {
        const line = pending.trim();
        if (line.startsWith("{")) {
          const msg = safeParse(line);
          if (msg) opts.onLine?.(msg);
        }
      });
    }
    return child.exited.then(({ code, signal }) => {
      if (!given) rmSync(file, { force: true });
      opts.signal?.removeEventListener("abort", onAbort);
      if (opts.signal?.aborted) throw cancelled();
      const exit = code ?? (signal ? 130 : 1);
      if ((opts.okCodes ?? [0]).includes(exit)) return { code: exit };
      throw resticError(exit, stderr, opts.what);
    });
  }
}

/**
 * Bounds restic's memory so a small computer (a 4 GB Solo) isn't put at risk by a backup or a restore. restic is Go:
 * it compresses with one worker per processor (GOMAXPROCS), and its heap grows to twice what is live (GOGC=100)
 * unless a soft limit says otherwise (GOMEMLIMIT). Measured with restic 0.19.1 on 400 MB: a backup's peak went from
 * 290 MiB on 16 processors to 77 MiB with 2 processors, GOGC=50 and a 384 MiB limit; restore and dump stay near
 * 150 MiB. The limit is an eighth of the machine's memory (256 MiB to 1 GiB). The host's own settings win.
 */
export function resticRuntimeEnv(
  machine: { memory: number; processors: number } = {
    memory: totalmem(),
    processors: availableParallelism(),
  },
): Record<string, string> {
  const mib = 1024 * 1024;
  const limit = Math.min(1024, Math.max(256, Math.floor(machine.memory / 8 / mib)));
  const processors = Math.max(1, Math.min(machine.processors, machine.memory <= 8 * 1024 * mib ? 2 : 4));
  return { GOMAXPROCS: String(processors), GOGC: "50", GOMEMLIMIT: `${limit}MiB` };
}

function cancelled(): ApiError {
  return new ApiError("conflict", "The backup was cancelled.", { reason: "cancelled" });
}

/** The retention arguments (backups.md section 5): one node's TurnPanel snapshots, pinned ones always kept. */
export function forgetArgs(p: ForgetPolicy): string[] {
  const args = ["forget", "--retry-lock", RETRY_LOCK, "--group-by", "host"];
  if (p.tags.length) args.push("--tag", p.tags.join(","));
  if (p.host) args.push("--host", p.host);
  // restic refuses a forget that keeps nothing; the newest is always kept.
  args.push("--keep-last", "1");
  if (p.daily > 0) args.push("--keep-daily", String(p.daily));
  if (p.weekly > 0) args.push("--keep-weekly", String(p.weekly));
  if (p.monthly > 0) args.push("--keep-monthly", String(p.monthly));
  for (const t of p.keepTags ?? []) args.push("--keep-tag", t);
  if (p.prune) args.push("--prune");
  if (p.dryRun) args.push("--dry-run");
  return args;
}

/**
 * restic's exit codes (restic's own documentation, 0.19): 0 done, 1 a fatal error, 2 a crash, 3 a backup that couldn't
 * read some files (allowed where it is expected), 10 no repository there, 11 the repository is locked, 12 the wrong
 * password, 130 interrupted. `details.resticExit` keeps the code, `details.reason` names it.
 */
export function resticError(code: number, stderr: string, what: string): ApiError {
  const said = lastFatal(stderr);
  const details = (reason: string) => ({ reason, resticExit: code, ...(said ? { restic: said } : {}) });
  switch (code) {
    case 10:
      return new ApiError(
        "not_found",
        `There is no backup repository at that address (${what}). Check the bucket and prefix.`,
        details("no_repository"),
      );
    case 11:
      return new ApiError(
        "conflict",
        `The repository is in use by another backup or check (${what}). Try again when it has finished.`,
        details("locked"),
      );
    case 12:
      return new ApiError(
        "forbidden",
        "That password or recovery key doesn't open this repository.",
        details("wrong_password"),
      );
    case 130:
      return new ApiError("conflict", `restic was interrupted while ${what}.`, details("interrupted"));
    case 2:
      return new ApiError(
        "internal",
        `restic stopped unexpectedly while ${what}.${said ? ` It said: ${said}` : ""}`,
        details("crashed"),
      );
    default:
      return new ApiError(
        "unavailable",
        `restic failed while ${what}${said ? `: ${said}` : "."}`,
        details(credentialProblem(stderr) ? "credentials" : "failed"),
      );
  }
}

function lastFatal(stderr: string): string | undefined {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  // With --json restic writes its errors as JSON lines and ends with "Fatal: There were N errors", which says
  // nothing; the errors themselves do (found 2026-11-13: a move's restore said only that).
  const errors = lines
    .map(safeParse)
    .filter((m) => m?.message_type === "error")
    .map((m) => {
      const e = (m as { error?: { message?: unknown }; item?: unknown }).error;
      return typeof e?.message === "string" ? e.message : undefined;
    })
    .filter((m): m is string => Boolean(m));
  if (errors.length) {
    const first = errors[0] as string;
    const text = errors.length > 1 ? `${first} (and ${errors.length - 1} more)` : first;
    return text.length > 400 ? `${text.slice(0, 400)}...` : text;
  }
  const fatal = lines.find((l) => l.startsWith("Fatal:")) ?? lines.at(-1);
  if (!fatal) return undefined;
  const text = fatal.replace(/^Fatal:\s*/, "");
  return text.length > 400 ? `${text.slice(0, 400)}...` : text;
}

function credentialProblem(stderr: string): boolean {
  return /AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|403 Forbidden|ExpiredToken/i.test(stderr);
}

function safeParse(line: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(line) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseJson(text: string, what: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some commands print a line of text before their JSON.
    const at = trimmed.search(/^[[{]/m);
    if (at >= 0) {
      try {
        return JSON.parse(trimmed.slice(at));
      } catch {
        // fall through
      }
    }
    throw new ApiError("unavailable", `${what} answered something that isn't JSON.`, {
      reason: "bad_output",
    });
  }
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

function toProgress(msg: Record<string, unknown>): BackupProgress {
  return {
    percentDone: num(msg.percent_done),
    totalFiles: num(msg.total_files),
    filesDone: num(msg.files_done),
    totalBytes: num(msg.total_bytes),
    bytesDone: num(msg.bytes_done),
    secondsElapsed: num(msg.seconds_elapsed),
    secondsRemaining: typeof msg.seconds_remaining === "number" ? msg.seconds_remaining : null,
    currentFiles: Array.isArray(msg.current_files) ? msg.current_files.map(String) : [],
  };
}

function toSnapshot(s: Record<string, unknown>): Snapshot {
  const sum = s.summary as Record<string, unknown> | undefined;
  return {
    id: String(s.id),
    shortId: String(s.short_id ?? String(s.id).slice(0, 8)),
    time: String(s.time),
    hostname: String(s.hostname ?? ""),
    tags: Array.isArray(s.tags) ? s.tags.map(String) : [],
    paths: Array.isArray(s.paths) ? s.paths.map(String) : [],
    ...(typeof s.original === "string" ? { original: s.original } : {}),
    ...(sum
      ? {
          summary: {
            filesNew: num(sum.files_new),
            filesChanged: num(sum.files_changed),
            filesUnmodified: num(sum.files_unmodified),
            dataAdded: num(sum.data_added),
            totalFilesProcessed: num(sum.total_files_processed),
            totalBytesProcessed: num(sum.total_bytes_processed),
          },
        }
      : {}),
  };
}

function toLsEntry(n: Record<string, unknown>): LsEntry {
  return {
    name: String(n.name ?? ""),
    type: String(n.type ?? "file") as LsEntry["type"],
    path: String(n.path ?? ""),
    size: num(n.size),
    mode: num(n.mode),
    permissions: String(n.permissions ?? ""),
    mtime: String(n.mtime ?? ""),
    uid: num(n.uid),
    gid: num(n.gid),
    ...(typeof n.linktarget === "string" ? { linkTarget: n.linktarget } : {}),
  };
}

// -------------------------------------------------------------------------------------------------
// The real runner

export interface NodeResticSpawnerOptions {
  /** The restic binary (`restic_binary`). */
  binary: string;
  /**
   * The container helper, when `turnpanel-sandbox --probe` says it can make user namespaces (Linux, TurnPanel
   * Server). restic then runs as `turnpanel-sandbox userns [--bind ...] [--chdir ...] -- <restic> ...`.
   */
  sandboxBinary?: string;
}

export class NodeResticSpawner implements ResticSpawner {
  readonly userNamespace: boolean;

  constructor(private readonly o: NodeResticSpawnerOptions) {
    this.userNamespace = Boolean(o.sandboxBinary);
  }

  spawn(spec: ResticSpawn): ResticChild {
    let program = this.o.binary;
    let args = spec.args;
    if (this.o.sandboxBinary) {
      const wrap = ["userns"];
      for (const b of spec.binds ?? []) wrap.push("--bind", `${b.source}:${b.target}`);
      if (spec.cwd) wrap.push("--chdir", spec.cwd);
      args = [...wrap, "--", this.o.binary, ...spec.args];
      program = this.o.sandboxBinary;
    } else if (spec.binds?.length) {
      throw new Error("Binds need the user-namespace helper.");
    }
    const child: ChildProcess = spawn(program, args, {
      env: spec.env,
      ...(spec.cwd ? { cwd: spec.cwd } : {}),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once("error", (err) => {
        child.stderr?.emit(
          "data",
          Buffer.from(`Fatal: couldn't start restic (${program}): ${err.message}\n`),
        );
        resolve({ code: 1, signal: null });
      });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    return {
      stdout: child.stdout as Readable,
      stderr: child.stderr as Readable,
      exited,
      kill: (signal) => {
        child.kill(signal ?? "SIGINT");
      },
    };
  }
}
