import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";
import { healthStatus } from "./health.js";

/**
 * Scheduled, encrypted, incremental backups to S3-compatible stores (backups.md). The schemas here are the JSON
 * columns of `backup_targets`, `backup_plans`, `backup_runs` and `backup_snapshots` (data-schemas.md section 2) as
 * well as the tools' input and output, so the browse and restore tools, the UI and the engine share one shape.
 */

const session = exposedTo("session");
const admin = { access: "workspace_admin", exposure: session, scope: "workspace" } as const;

// ------------------------------------------------------------------------------------------ plans

/** A time zone name such as `Europe/Amsterdam`, one this runtime knows. */
export const timeZoneName = z
  .string()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, "An IANA time zone such as Europe/Amsterdam");

/**
 * `{ kind: "daily", at: "02:30" }`, in `timeZone` when given (an IANA name; a managed target's file sets its
 * computer's zone) and otherwise in the node's own, or every 1 to 12 hours.
 */
export const backupSchedule = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("daily"),
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "A time of day such as 02:30"),
    timeZone: timeZoneName.optional(),
  }),
  z.object({ kind: z.literal("hourly"), every: z.number().int().min(1).max(12) }),
]);
export type BackupSchedule = z.infer<typeof backupSchedule>;

/** How many restore points of each kind are kept (`restic forget --keep-*`); pinned ones always are. */
export const backupRetention = z.object({
  daily: z.number().int().min(1).max(3660),
  weekly: z.number().int().min(0).max(520),
  monthly: z.number().int().min(0).max(1200),
});
export type BackupRetention = z.infer<typeof backupRetention>;

/** Which spaces a run backs up; the organization's part is always in it. */
export const backupScope = z.object({
  spaces: z.union([z.literal("all"), z.array(z.string()).min(1)]),
});
export type BackupScope = z.infer<typeof backupScope>;

export const DEFAULT_SCHEDULE: BackupSchedule = { kind: "daily", at: "02:30" };
export const DEFAULT_RETENTION: BackupRetention = { daily: 14, weekly: 8, monthly: 0 };
export const DEFAULT_SCOPE: BackupScope = { spaces: "all" };

export const backupPlan = z.object({
  targetId: z.string(),
  enabled: z.boolean(),
  schedule: backupSchedule,
  retention: backupRetention,
  scope: backupScope,
  /** A managed target's plan is set by its file (backups.md section 3) unless the file says `planEditable`. */
  managed: z.boolean(),
  /** The zone a daily time is in: the schedule's own `timeZone`, else the node's. */
  timeZone: z.string(),
  /** When the next scheduled run is due on this node, or null while the plan is off. */
  nextRunAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type BackupPlanView = z.infer<typeof backupPlan>;

// ------------------------------------------------------------------------------------------ targets

export const BACKUP_TARGET_KINDS = ["s3", "managed"] as const;

export const backupTarget = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(BACKUP_TARGET_KINDS),
  /** `https://...`; for a managed target, the repository address its file gives. */
  endpoint: z.string(),
  region: z.string().nullable(),
  /** Empty for a managed target. */
  bucket: z.string(),
  prefix: z.string().nullable(),
  pathStyle: z.boolean(),
  accessKeyId: z.string().nullable(),
  /** Where the restic repository is, without credentials: `s3:<endpoint>/<bucket>/<prefix>/turnpanel/<org>`. */
  repository: z.string(),
  /** A managed target can't be edited or removed in the app. */
  locked: z.boolean(),
  /** Managed only: the file's `note`, shown beside the lock. */
  note: z.string().nullable(),
  /** Whether the plan may be changed here: always for an S3 target, for a managed one when its file says so. */
  planEditable: z.boolean(),
  /** Whether a recovery key slot exists (its words are shown once, never again). */
  hasRecoveryKey: z.boolean(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  lastOkAt: z.string().nullable(),
  lastError: z.string().nullable(),
  state: z.object({
    /** `workspace.backups` for this target (backups.md section 6, step 5); `info` before its first restore point. */
    health: healthStatus.exclude(["unknown"]),
    /** What the health check said when it isn't `pass`. */
    healthMessage: z.string().nullable(),
    /** The newest restore point that finished ok (or partial), from the index. */
    lastOkAt: z.string().nullable(),
    nextRunAt: z.string().nullable(),
    /** The repository's stored size, from the last `restic stats`, or null when not measured yet. */
    bytesUsed: z.number().nullable(),
    /** Restore points in the index. */
    restorePoints: z.number().int().nonnegative(),
    /**
     * What the last run couldn't read (no user namespace here, so restic ran as the server's own user): a space's
     * own paths (`/space/...`) where they are a space's, else snapshot paths. Empty when everything was read.
     */
    unreadable: z.array(z.string()),
    /** The run in progress on this node, if any. */
    runningRunId: z.string().nullable(),
  }),
});
export type BackupTargetView = z.infer<typeof backupTarget>;

/**
 * One step of the connection check (backups.md section 3): `list` the bucket, `write` (and delete) a test object,
 * make or open the `repository`. A failed `backups.targets.add` or `.test` answers an ApiError whose details hold
 * `checks` (these) and `reason` (`connection_check`, `repository_exists`, `wrong_password`, `no_repository`).
 */
export const targetCheck = z.object({
  step: z.enum(["list", "write", "repository"]),
  ok: z.boolean(),
  /** What happened, in plain words; for a failure, what to do about it. */
  message: z.string(),
});
export type TargetCheck = z.infer<typeof targetCheck>;

/** Why `backups.targets.add` (or `.test`) refused, in its ApiError's `reason`. */
export const TARGET_CHECK_REASONS = [
  "connection_check",
  "repository_exists",
  "wrong_password",
  "no_repository",
] as const;

/** The details of that ApiError: the checks so far (the failed one last), and the reason. */
export const targetCheckFailure = z.object({
  checks: z.array(targetCheck).optional(),
  reason: z.enum(TARGET_CHECK_REASONS).optional(),
});
export type TargetCheckFailure = z.infer<typeof targetCheckFailure>;

const endpointUrl = z
  .string()
  .url()
  .refine((u) => /^https?:\/\//.test(u), "An http:// or https:// address");

export const backupsTargetsList = defineTool({
  name: "backups.targets.list",
  annotations: { readOnlyHint: true },
  description:
    "List the places backups go (S3-compatible buckets, and managed targets), each with its last good backup, next run, size and health. Never returns keys.",
  input: z.object({}),
  output: z.object({ items: z.array(backupTarget) }),
  ...admin,
  director: "allow",
});

export const backupsTargetsAdd = defineTool({
  name: "backups.targets.add",
  description:
    "Add an S3-compatible bucket to back up to. TurnPanel checks it first (lists the bucket, writes and deletes a test object), then makes the restic repository, or opens the one already there with `existingPassword` (its password or recovery key). A new repository gets a recovery key, returned once in `recoveryKey`: show it and have it saved, it is never shown again.",
  input: z.object({
    name: z.string().trim().min(1).max(80),
    endpoint: endpointUrl,
    region: z.string().trim().max(64).optional(),
    bucket: z
      .string()
      .trim()
      .min(3)
      .max(63)
      .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, "A bucket name: lower case letters, digits, dots and hyphens"),
    prefix: z
      .string()
      .trim()
      .max(200)
      .regex(/^[A-Za-z0-9._\-/]*$/, "Letters, digits, dots, hyphens, underscores and slashes")
      .optional(),
    pathStyle: z.boolean().optional(),
    accessKeyId: z.string().trim().min(1).max(256),
    secretAccessKey: z.string().min(1).max(512),
    existingPassword: z.string().min(1).max(1024).optional(),
  }),
  output: z.object({
    target: backupTarget,
    recoveryKey: z.string().nullable(),
    checks: z.array(targetCheck),
  }),
  ...admin,
  auditInput: ["name", "endpoint", "bucket", "prefix"],
  director: "never",
});

export const backupsTargetsUpdate = defineTool({
  name: "backups.targets.update",
  description:
    "Change a target's name, address, region, path style or keys. The bucket and prefix can't change (the repository is there): add a new target instead. Checked again before it is saved. Refused for a managed target.",
  input: z.object({
    targetId: z.string(),
    name: z.string().trim().min(1).max(80).optional(),
    endpoint: endpointUrl.optional(),
    region: z.string().trim().max(64).optional(),
    pathStyle: z.boolean().optional(),
    accessKeyId: z.string().trim().min(1).max(256).optional(),
    secretAccessKey: z.string().min(1).max(512).optional(),
  }),
  output: backupTarget,
  ...admin,
  auditInput: ["targetId", "name", "endpoint"],
  director: (input) => (input.secretAccessKey !== undefined ? "never" : "allow"),
});

export const backupsTargetsRemove = defineTool({
  name: "backups.targets.remove",
  description:
    "Stop backing up to a target and forget it here: its plan, runs and index go, and its keys are deleted. The repository is left in the bucket. When `confirmName` is given it must be the target's name (the screen asks for it to be typed). Refused for a managed target.",
  input: z.object({ targetId: z.string(), confirmName: z.string().optional() }),
  output: z.object({ removed: z.literal(true) }),
  ...admin,
  auditInput: ["targetId"],
  director: "confirm",
});

export const backupsTargetsTest = defineTool({
  name: "backups.targets.test",
  description: "Check a target again: list the bucket, write and delete a test object, open the repository.",
  input: z.object({ targetId: z.string() }),
  output: z.object({ ok: z.boolean(), checks: z.array(targetCheck), target: backupTarget }),
  ...admin,
  auditInput: ["targetId"],
  director: "allow",
});

export const backupsRecoveryKeyReplace = defineTool({
  name: "backups.recoveryKey.replace",
  description:
    "Make a new recovery key for a target's repository and remove the old one, which stops working. The new key is returned once.",
  input: z.object({ targetId: z.string() }),
  output: z.object({ recoveryKey: z.string() }),
  ...admin,
  auditInput: ["targetId"],
  director: "confirm",
});

// ------------------------------------------------------------------------------------------ plans

export const backupsPlanGet = defineTool({
  name: "backups.plan.get",
  annotations: { readOnlyHint: true },
  description: "A target's plan: whether it runs, when, how long restore points are kept, which spaces.",
  input: z.object({ targetId: z.string() }),
  output: backupPlan,
  ...admin,
  director: "allow",
});

export const backupsPlanSet = defineTool({
  name: "backups.plan.set",
  description:
    "Change a target's plan. Give only what changes. A managed target's plan is refused unless its file allows it.",
  input: z.object({
    targetId: z.string(),
    enabled: z.boolean().optional(),
    schedule: backupSchedule.optional(),
    retention: backupRetention.optional(),
    scope: backupScope.optional(),
  }),
  output: backupPlan,
  ...admin,
  auditInput: ["targetId", "enabled", "schedule", "retention", "scope"],
  director: "confirm",
});

// ------------------------------------------------------------------------------------------ runs

export const BACKUP_RUN_STATES = ["queued", "running", "ok", "partial", "failed", "cancelled"] as const;
export const BACKUP_RUN_TRIGGERS = ["schedule", "manual", "retry", "catch_up"] as const;

export const BACKUP_PHASES = [
  "databases",
  "freezing",
  "uploading",
  "retention",
  "index",
  "checking",
] as const;

/** A run's progress while it is queued or running. */
export const backupProgress = z.object({
  filesDone: z.number(),
  filesTotal: z.number().nullable(),
  bytesDone: z.number(),
  bytesTotal: z.number().nullable(),
  /** restic's own estimate, in seconds, or null. */
  etaSeconds: z.number().nullable(),
  /** What it is doing now, in words: "Copying databases", "Reading files", "Applying retention", "Checking". */
  phase: z.string().nullable(),
  /** The same, as a stable name (`BACKUP_PHASES`). */
  step: z.enum(BACKUP_PHASES),
  percent: z.number(),
});
export type BackupProgressView = z.infer<typeof backupProgress>;

export const backupRun = z.object({
  id: z.string(),
  targetId: z.string(),
  nodeId: z.string(),
  trigger: z.enum(BACKUP_RUN_TRIGGERS),
  /** 1 for the first try; retries are 2 and 3 (10 and 30 minutes later). */
  attempt: z.number().int(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  state: z.enum(BACKUP_RUN_STATES),
  bytesAdded: z.number().nullable(),
  files: z.number().nullable(),
  error: z.string().nullable(),
  /** The restore point it made (`backup_snapshots.id`). */
  snapshotId: z.string().nullable(),
  progress: backupProgress.nullable(),
  nextRetryAt: z.string().nullable(),
});
export type BackupRunView = z.infer<typeof backupRun>;

export const backupsRun = defineTool({
  name: "backups.run",
  description:
    "Back up now to a target. Answers at once with the run; follow it with backups.runs.list. `conflict` if a run to that target is already going.",
  input: z.object({ targetId: z.string() }),
  output: backupRun,
  ...admin,
  auditInput: ["targetId"],
  director: "allow",
});

export const backupsRunsList = defineTool({
  name: "backups.runs.list",
  annotations: { readOnlyHint: true },
  description: "Recent backup runs, newest first, with progress for the one running.",
  input: z.object({ targetId: z.string().optional(), limit: z.number().int().min(1).max(200).default(50) }),
  output: z.object({ items: z.array(backupRun) }),
  ...admin,
  director: "allow",
});

export const backupsRunsCancel = defineTool({
  name: "backups.runs.cancel",
  description: "Stop a backup run that is going. Nothing half made is kept as a restore point.",
  input: z.object({ runId: z.string() }),
  output: backupRun,
  ...admin,
  auditInput: ["runId"],
  director: "allow",
});

// ------------------------------------------------------------------------------------------ restore points

/** Where a space's own paths are in a restore point (`/space` -> `spaces/<id>/space`), from its manifest. */
export const manifestSpace = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["regular", "super", "local", "director"]),
  sandbox: z.enum(["vm", "container", "host"]),
  icon: z.string().nullable(),
  /**
   * The space's own paths (`/space`, `/data`, `/work`, `/home`, `/srv/turnpanel`) to folders in the snapshot
   * (`/spaces/<id>/folder`), or for a VM's `/data` to its disk image (`{ image: "/spaces/<id>/disks/data.img" }`).
   */
  paths: z.record(z.string(), z.union([z.string(), z.object({ image: z.string() })])),
  /** Snapshot paths of the space's own files that aren't browsable paths of the space (its database, disk image). */
  files: z.array(z.string()),
  bytes: z.number(),
  /** A VM data disk read while the VM was running without a freeze (backups.md section 6, step 3). */
  crashConsistent: z.boolean(),
});
export type ManifestSpace = z.infer<typeof manifestSpace>;

export const manifestDatabase = z.object({
  /** In the snapshot: `/org/cluster.db`, `/spaces/<id>/space.db`, `/spaces/<id>/apps/<app>.sqlite`. */
  path: z.string(),
  spaceId: z.string().nullable(),
  bytes: z.number(),
  sha256: z.string(),
  /** `ok`, or the first problem `PRAGMA quick_check` found. */
  quickCheck: z.string(),
  schemaVersion: z.number().nullable(),
});
export type ManifestDatabase = z.infer<typeof manifestDatabase>;

/** `manifest.json` at the root of every restore point (backups.md section 4). */
export const backupManifest = z.object({
  format: z.literal(1),
  runId: z.string(),
  at: z.string(),
  nodeId: z.string(),
  turnpanelVersion: z.string(),
  organization: z.object({ id: z.string(), name: z.string() }),
  /** `"<ISO time>"` when every database was copied at one moment, else `"per-database"`. */
  consistentAt: z.string(),
  /** Snapshot paths of the organization's part. */
  org: z.array(z.string()),
  spaces: z.array(manifestSpace),
  databases: z.array(manifestDatabase),
  shares: z.array(z.object({ spaceId: z.string(), shareId: z.string(), name: z.string(), path: z.string() })),
  /** What was left out, in words people read (`images/`, "logs older than 7 days", the plan's own excludes). */
  excluded: z.array(z.string()),
  /** Files restic couldn't read, at most 200 (snapshot paths). */
  unreadable: z.array(z.string()),
});
export type BackupManifest = z.infer<typeof backupManifest>;

export const RESTORE_POINT_STATUSES = ["ok", "partial", "failed"] as const;

export const restorePointSpace = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["regular", "super", "local", "director"]),
  sandbox: z.enum(["vm", "container", "host"]),
  icon: z.string().nullable(),
  bytes: z.number(),
});

export const restorePoint = z.object({
  id: z.string(),
  targetId: z.string(),
  targetName: z.string(),
  /** restic's snapshot id. */
  resticId: z.string(),
  nodeId: z.string(),
  at: z.string(),
  bytesAdded: z.number(),
  bytesTotal: z.number(),
  /** Only the spaces the caller may see: with `spaceId`, that space alone. */
  spaces: z.array(restorePointSpace),
  status: z.enum(RESTORE_POINT_STATUSES),
  verifiedAt: z.string().nullable(),
  pinned: z.boolean(),
});
export type RestorePointView = z.infer<typeof restorePoint>;

export const backupsSnapshotsList = defineTool({
  name: "backups.snapshots.list",
  annotations: { readOnlyHint: true },
  description:
    "Restore points, newest first, with size, status, whether verified, and which spaces each holds. With `spaceId`, only those holding that space and only its part (a space's admins may ask for their space).",
  input: z.object({ targetId: z.string().optional(), spaceId: z.string().optional() }),
  output: z.object({ items: z.array(restorePoint) }),
  access: "workspace_admin",
  director: "allow",
  accessFor: (input) => (input.spaceId ? "space_admin" : "workspace_admin"),
  spaceFrom: (input) => input.spaceId,
  exposure: session,
  scope: "workspace",
});

export const backupsSnapshotPin = defineTool({
  name: "backups.snapshot.pin",
  description:
    "Keep a restore point whatever the retention says (`pinned: true`), or let retention decide again.",
  input: z.object({ snapshotId: z.string(), pinned: z.boolean() }),
  output: restorePoint,
  ...admin,
  auditInput: ["snapshotId", "pinned"],
  director: "allow",
});

// ------------------------------------------------------------------------------------------ shared folders

/** "Back up this folder" for one of a space's shared host folders (backups.md section 4), off by default. */
export const shareBackup = z.object({
  shareId: z.string(),
  backup: z.boolean(),
  /** The folder's name inside the space and its host path, for the switch's label. */
  name: z.string(),
  hostPath: z.string(),
});

const spaceAdmin = {
  access: "space_admin",
  director: "allow",
  exposure: session,
  scope: "workspace",
  spaceFrom: (input: { spaceId: string }) => input.spaceId,
} as const;

export const backupsSharesList = defineTool({
  name: "backups.shares.list",
  annotations: { readOnlyHint: true },
  description: "Whether each of a space's shared host folders is backed up with the space (off by default).",
  input: z.object({ spaceId: z.string() }),
  output: z.object({ items: z.array(shareBackup) }),
  ...spaceAdmin,
  director: "allow",
});

export const backupsSharesSet = defineTool({
  name: "backups.shares.set",
  description:
    'Turn "Back up this folder" on or off for one of a space\'s shared host folders. When on, the folder is in every restore point at shares/<spaceId>/<shareId>/.',
  input: z.object({ spaceId: z.string(), shareId: z.string(), backup: z.boolean() }),
  output: shareBackup,
  ...spaceAdmin,
  auditInput: ["spaceId", "shareId", "backup"],
  director: "allow",
});

// ------------------------------------------------------------------------------------------ paths

/** `turnpanel backup paths --json` (backups.md section 4). Host paths; `as` is where each is in a restore point. */
export const backupPaths = z.object({
  include: z.array(z.object({ path: z.string(), as: z.string() })),
  exclude: z.array(z.string()),
  databases: z.array(z.object({ path: z.string(), as: z.string(), spaceId: z.string().nullable() })),
  spaces: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.enum(["regular", "super", "local", "director"]),
      sandbox: z.enum(["vm", "container", "host"]),
      /** The space's own paths to host paths. */
      paths: z.record(z.string(), z.string()),
    }),
  ),
});
export type BackupPathsView = z.infer<typeof backupPaths>;
