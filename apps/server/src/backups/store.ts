import type { Readable } from "node:stream";
import type { ResticNode } from "./restic.js";

/**
 * What browsing and restoring need from the backups engine (backups.md sections 3 and 4): targets, the index of
 * restore points and a repository's environment. The engine's tables (`backup_targets`, `backup_snapshots`) and
 * its secrets sit behind it, so joining the two is a thin adapter.
 */
export interface BackupsStore {
  getTarget(targetId: string): BackupTargetRef | undefined;
  getSnapshot(snapshotId: string): BackupSnapshotRef | undefined;
  /** Newest first. With `spaceId`, only restore points that hold that space. */
  listSnapshots(filter?: { targetId?: string; spaceId?: string }): BackupSnapshotRef[];
  /** `RESTIC_REPOSITORY`, `RESTIC_PASSWORD_FILE`, `AWS_*` for the target's repository (backups.md section 2). */
  repositoryEnv(targetId: string): Promise<Record<string, string>>;
}

export interface BackupTargetRef {
  id: string;
  name: string;
  kind: "s3" | "managed";
}

/** A space as the restore point's manifest describes it (backups.md section 4). */
export interface SnapshotSpace {
  id: string;
  name: string;
  /** `regular`, `super` (Computer) or `local`. */
  kind: string;
  /** `vm` or `container` for a regular space. */
  sandbox?: string;
  icon?: string;
  /**
   * Where the space's own paths are in the snapshot: `{ "/space": "/spaces/<id>/folder", ... }`. A VM's `/data` is
   * its disk image: `{ "/data": { "image": "/spaces/<id>/disks/data.img" } }`. Absent: the layout of section 4.
   */
  paths?: Record<string, string | { image: string }>;
  bytes?: number;
}

/** One row of the restore point index (`backup_snapshots`). */
export interface BackupSnapshotRef {
  id: string;
  targetId: string;
  /** The snapshot's id in the restic repository. */
  resticId: string;
  at: string;
  status: "ok" | "partial" | "failed";
  spaces: SnapshotSpace[];
}

/** The parts of the engine's `ResticRunner` browsing and restoring use (backups.md section 2). */
export interface ResticOps {
  ls(snapshotId: string, dir: string): Promise<ResticNode[]>;
  dump(snapshotId: string, path: string, opts?: { archive?: "zip" | "tar" }): Readable;
  restore(snapshotId: string, opts: { target: string; include: string[] }): Promise<void>;
}

/**
 * Makes a runner for a repository's environment. `userns` runs restic in the service account's user namespace, for
 * a container space's subordinate-uid files (backups.md section 2).
 */
export type ResticFactory = (env: Record<string, string>, opts?: { userns?: boolean }) => ResticOps;
