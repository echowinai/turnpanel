import type { backupRestoreTools, backupTools } from "@turnpanel/api";
import type { ToolInput, ToolName, ToolOutput } from "../api/tools";

/**
 * The shapes the backups screens read and send (docs/specs/backups.md sections 3 to 10), named for the screens.
 * None is written out here: every one is the input or output of a tool definition in `@turnpanel/api`
 * (`tools/backups.ts`, `tools/backups-restore.ts`), indexed in the UI's tool map (`api/tools.ts`), or for setup's
 * restore the zod schemas of its routes there, so the server and the screens can't disagree.
 *
 * Every tool is a workspace tool (`POST /api/v1/tools/<name>`); a space is named in the input as `spaceId`, as the
 * spec's table writes it. Times are ISO strings, sizes are bytes.
 */

export type BackupToolName = Extract<ToolName, `backups.${string}`>;
export type BackupInput<N extends BackupToolName> = ToolInput<N>;
export type BackupOutput<N extends BackupToolName> = ToolOutput<N>;

// ---------- targets (section 3) ----------

export type BackupTarget = backupTools.BackupTargetView;
export type BackupTargetState = BackupTarget["state"];
/** The health check `workspace.backups` for one target (section 6, step 5); `info` while it has no restore point. */
export type BackupHealth = BackupTargetState["health"];

export type AddTargetInput = BackupInput<"backups.targets.add">;
export type AddTargetResult = BackupOutput<"backups.targets.add">;
export type UpdateTargetInput = BackupInput<"backups.targets.update">;

/** One step of the connection check (section 3: list, write and delete a test object, make or open the repository). */
export type TargetCheck = backupTools.TargetCheck;

/**
 * The details of an `ApiError` from `backups.targets.add` or `.test`: which checks passed and which failed, and why
 * (`repository_exists` when a repository is there already and `existingPassword` is needed).
 */
export type TargetCheckErrorDetails = backupTools.TargetCheckFailure;

// ---------- plans (section 5) ----------

export type Schedule = backupTools.BackupSchedule;
export type Retention = backupTools.BackupRetention;
export type Scope = backupTools.BackupScope;
export type BackupPlan = backupTools.BackupPlanView;
export type SetPlanInput = BackupInput<"backups.plan.set">;

// ---------- runs (section 6) ----------

export type BackupRun = backupTools.BackupRunView;
export type RunState = BackupRun["state"];
export type RunProgress = backupTools.BackupProgressView;

// ---------- restore points (sections 4 and 7.1) ----------

export type RestorePoint = backupTools.RestorePointView;
export type SnapshotSpace = RestorePoint["spaces"][number];
export type SnapshotEntry = backupRestoreTools.BackupEntry;
export type BrowseResult = BackupOutput<"backups.snapshot.browse">;

// ---------- restores (sections 7.2 and 7.3) ----------

export type RestoreMode = NonNullable<BackupInput<"backups.restore.space">["mode"]>;
export type RestoreStatus = backupRestoreTools.RestoreStatus;

// ---------- shared host folders (section 4, "Back up this folder") ----------

export type ShareBackup = BackupOutput<"backups.shares.set">;

/** A restore point's file or folder (a folder comes as a zip); `inline` for the in-app preview (section 7.1). */
export function snapshotDownloadUrl(
  snapshotId: string,
  spaceId: string,
  path: string,
  o: { inline?: boolean } = {},
): string {
  const query = new URLSearchParams({ space: spaceId, path });
  if (o.inline) query.set("inline", "1");
  return `/api/v1/backups/snapshots/${encodeURIComponent(snapshotId)}/download?${query.toString()}`;
}

// ---------- setup's restore (section 7.4): routes, not tools ----------

export const SETUP_RESTORE_PATH = "/api/v1/setup/restore";

/** `POST /api/v1/setup/restore/open`: the target and a key; answers what the repository holds. */
export type SetupRestoreOpenInput = backupRestoreTools.SetupRestoreOpenInput;
export type SetupRestorePoint = backupRestoreTools.SetupRestorePoint;
export type SetupRestoreCatalogue = backupRestoreTools.SetupRestoreCatalogue;
/** `POST /api/v1/setup/restore/start`. Refused (`conflict`) when the data folder isn't empty. */
export type SetupRestoreStartInput = backupRestoreTools.SetupRestoreStartInput;
/**
 * `GET /api/v1/setup/restore`: where a restore into this machine stands. After a restore it keeps answering `done`
 * with `restoredFrom`, which the app's banner reads; `idle` on a machine that wasn't restored.
 */
export type SetupRestoreStatus = backupRestoreTools.SetupRestoreStatus;
