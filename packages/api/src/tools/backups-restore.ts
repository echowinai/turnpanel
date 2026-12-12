import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Browsing and restoring from restore points (backups.md section 7). Organization admins reach every restore point
 * and every space in it; a space's admins only that space's part; members nothing. The tools are workspace tools with
 * the space in their input, and the handler asks the broker for the caller's role in it, so a space that no longer
 * exists can still be restored as new by an organization admin.
 */

/** Sockets, devices and pipes are left out of listings: they can't be downloaded or restored. */
export const backupEntryType = z.enum(["file", "dir", "symlink"]);

export const backupEntry = z.object({
  name: z.string(),
  type: backupEntryType,
  size: z.number().int().nonnegative(),
  /** ISO time; empty where the source doesn't say (a VM's disk image). */
  mtime: z.string(),
  /** As `ls -l` shows it: "-rw-r--r--", "drwxr-xr-x". */
  mode: z.string(),
});
export type BackupEntry = z.infer<typeof backupEntry>;

const where = {
  snapshotId: z.string().min(1),
  spaceId: z.string().min(1),
};

export const backupsSnapshotBrowse = defineTool({
  name: "backups.snapshot.browse",
  description:
    "List a folder of a space as a restore point holds it. Paths are the space's own: /space/..., /data/..., /work/... (/ lists which of them the restore point has). Organization admins see every space; a space's admins see their space.",
  input: z.object({ ...where, path: z.string().min(1).default("/") }),
  output: z.object({ path: z.string(), entries: z.array(backupEntry) }),
  access: "space_admin",
  director: "allow",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["snapshotId", "spaceId", "path"],
});

/**
 * Behind `GET /api/v1/backups/snapshots/<id>/download` (backups.md section 7.1): decides and records the download;
 * the route then streams it. Not offered to harnesses: they browse and restore, and a download is for a person.
 */
export const backupsSnapshotDownload = defineTool({
  name: "backups.snapshot.download",
  description: "Check and record a download from a restore point. Used by the download route.",
  input: z.object({ ...where, path: z.string().min(1) }),
  output: z.object({
    name: z.string(),
    as: z.enum(["file", "zip", "tar"]),
    size: z.number().int().nonnegative().optional(),
  }),
  access: "space_admin",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  internal: true,
  auditInput: ["snapshotId", "spaceId", "path"],
});

export const RESTORE_STATES = ["running", "done", "failed"] as const;

export const restoreItem = z.object({
  path: z.string(),
  /** What was already there, kept beside it: "/work/report (before restore).pdf". */
  keptAs: z.string().optional(),
});

/** What `backups.restore.status` answers, and what starting a restore answers at once (`restoreId`). */
export const restoreStatus = z.object({
  restoreId: z.string(),
  kind: z.enum(["files", "space"]),
  mode: z.enum(["new", "replace"]).optional(),
  snapshotId: z.string(),
  spaceId: z.string(),
  state: z.enum(RESTORE_STATES),
  /** What it is doing now, in plain words; null once it has finished. */
  phase: z.string().nullable(),
  filesDone: z.number().int().nonnegative(),
  filesTotal: z.number().int().nonnegative().nullable(),
  bytesDone: z.number().int().nonnegative(),
  bytesTotal: z.number().int().nonnegative().nullable(),
  error: z.string().nullable(),
  startedBy: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  /** Each path of a files restore, and where what was there went. */
  items: z.array(restoreItem).optional(),
  /** Once done. */
  result: z
    .object({
      /** The space restored into: the new space, or the replaced one's id (and for files, the space). */
      spaceId: z.string().optional(),
      spaceName: z.string().optional(),
      /** What was already there, kept beside the restored items as "<name> (before restore)", as space paths. */
      keptBeside: z.array(z.string()).optional(),
      /** `replace`: the archived space that holds what was replaced, deleted after 7 days unless restored. */
      setAsideSpaceId: z.string().optional(),
    })
    .nullable(),
});
export type RestoreStatus = z.infer<typeof restoreStatus>;

export const backupsRestoreFiles = defineTool({
  name: "backups.restore.files",
  description:
    'Restore files or folders of a space from a restore point to where they were. Anything there now is kept beside it as "<name> (before restore)". Answers at once; follow it with backups.restore.status.',
  input: z.object({ ...where, paths: z.array(z.string().min(1)).min(1).max(100) }),
  output: restoreStatus,
  access: "space_admin",
  director: "confirm",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["snapshotId", "spaceId", "paths"],
});

export const backupsRestoreSpace = defineTool({
  name: "backups.restore.space",
  description:
    'Restore a whole space from a restore point. `new` (the default) makes a new space, "<name> (<date>)", and leaves the current one alone; `replace` archives the current space (kept 7 days) and puts the restore point in its place. Either way its jobs and automations stay paused until someone starts them. `replace` is for organization admins.',
  input: z.object({
    ...where,
    mode: z.enum(["new", "replace"]).default("new"),
    name: z.string().min(1).max(80).optional(),
  }),
  output: restoreStatus,
  access: "space_admin",
  director: "confirm",
  accessFor: (input) => (input.mode === "replace" ? "workspace_admin" : "space_admin"),
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["snapshotId", "spaceId", "mode", "name"],
});

export const backupsRestoreStatus = defineTool({
  name: "backups.restore.status",
  description: "How a restore is going: its step, progress, and what it restored or why it failed.",
  input: z.object({ restoreId: z.string().min(1) }),
  output: restoreStatus,
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["restoreId"],
});

export const backupsRestoreResume = defineTool({
  name: "backups.restore.resume",
  description:
    "Start the jobs and automations of a restored space (they stay paused after a restore), or with no space, of every space a restore left paused.",
  input: z.object({ spaceId: z.string().min(1).optional() }),
  output: z.object({ resumed: z.array(z.string()) }),
  access: "space_admin",
  director: "confirm",
  accessFor: (input) => (input.spaceId ? "space_admin" : "workspace_admin"),
  spaceFrom: (input) => input.spaceId,
  exposure: exposedTo("session", "key"),
  scope: "workspace",
  auditInput: ["spaceId"],
});

// ------------------------------------------------------------------------------------------ setup's restore

/**
 * Setup's "Restore from a backup" (backups.md section 7.4) is three routes, not tools; their bodies and answers are
 * here so the server and the UI share them.
 */
export const SETUP_RESTORE_STATES = ["idle", "running", "done", "failed"] as const;

/** `POST /api/v1/setup/restore/open`: the target, and the recovery key or the repository password. */
export const setupRestoreOpenInput = z.object({
  endpoint: z.string(),
  region: z.string().optional(),
  bucket: z.string(),
  prefix: z.string().optional(),
  pathStyle: z.boolean().optional(),
  accessKeyId: z.string(),
  secretAccessKey: z.string(),
  recoveryKey: z.string().optional(),
  password: z.string().optional(),
  /** The setup link's token, when not on the machine itself (identity.md section 6). */
  setupToken: z.string().optional(),
});
export type SetupRestoreOpenInput = z.infer<typeof setupRestoreOpenInput>;

export const setupRestorePoint = z.object({
  /** restic's snapshot id. */
  id: z.string(),
  at: z.string(),
  /** What the manifest counts: every space's bytes and the databases'. */
  bytesTotal: z.number(),
  status: z.enum(["ok", "partial", "failed"]),
  /** Checks are the old machine's; a repository read afresh has none yet. */
  verifiedAt: z.string().nullable(),
  /** The node that made it (`--host <nodeId>`). */
  node: z.string().optional(),
  spaces: z.array(z.object({ id: z.string(), name: z.string() })),
});
export type SetupRestorePoint = z.infer<typeof setupRestorePoint>;

/** What `open` answers. `openId` keeps the keys on the server for an hour, so `start` doesn't send them again. */
export const setupRestoreCatalogue = z.object({
  openId: z.string(),
  organizations: z.array(
    z.object({ id: z.string(), name: z.string(), restorePoints: z.array(setupRestorePoint) }),
  ),
});
export type SetupRestoreCatalogue = z.infer<typeof setupRestoreCatalogue>;

/** `POST /api/v1/setup/restore/start`; `snapshotId` is a restic id, its short form, or `latest`. */
export const setupRestoreStartInput = z.object({
  openId: z.string(),
  organizationId: z.string(),
  snapshotId: z.string().optional(),
  setupToken: z.string().optional(),
});
export type SetupRestoreStartInput = z.infer<typeof setupRestoreStartInput>;

/** `GET /api/v1/setup/restore`, and what `start` answers. After a restore it keeps answering `done`. */
export const setupRestoreStatus = z.object({
  state: z.enum(SETUP_RESTORE_STATES),
  phase: z.string().nullable(),
  filesDone: z.number(),
  bytesDone: z.number(),
  bytesTotal: z.number().nullable(),
  error: z.string().nullable(),
  /** The restore point's time. */
  restoredFrom: z.string().nullable(),
  organizationName: z.string().nullable(),
});
export type SetupRestoreStatus = z.infer<typeof setupRestoreStatus>;
