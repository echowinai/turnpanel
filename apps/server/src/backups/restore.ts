import { join, posix } from "node:path";
import { ApiError, type backupRestoreTools, newId } from "@turnpanel/api";
import type { Database } from "../storage/database.js";
import type { Area, BrowseEntry, Located, SnapshotBrowser } from "./browse.js";
import { locate, spacePath } from "./browse.js";
import type { BackupSnapshotRef, ResticOps, SnapshotSpace } from "./store.js";

/**
 * Restoring from a restore point (backups.md sections 7.2 and 7.3). Files are restored into a temporary folder on the
 * same file system as where they go, then each is moved into place; what is there already is kept beside it as
 * "<name> (before restore)". A space is restored as a new space through the space-migration import, or in place of
 * the current one, which is archived first. Restores run in the background; `status` follows them.
 */

/** A space as the restore needs it now (not as the restore point describes it). */
export interface RestoreSpaceInfo {
  id: string;
  name: string;
  kind: "regular" | "super" | "local" | "director";
  sandbox?: "vm" | "container";
  running: boolean;
}

/**
 * File operations in one area of a space (`/space`, `/data` or `/work`), as root there: on the host for `/space` and
 * a host space's `/work`, through the sandbox helper's user namespace for a container's data folder, through the
 * guest agent for a VM's data disk. Paths are the area's own: host paths, or paths in the VM.
 */
export interface AreaFiles {
  /** Where a space path is in this area's coordinates. */
  target(spacePath: string): string;
  /** A fresh folder on the same file system as the area's files, for this restore. */
  tempDir(restoreId: string): Promise<string>;
  /** Restores one item into `temp`; answers where it now is. */
  fill(temp: string, item: Located, from: FillSource): Promise<string>;
  exists(path: string): Promise<boolean>;
  /** A rename on one file system; `to` doesn't exist. */
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** Where a restored item comes from: the restore point and its repository (in the user namespace with `userns`). */
export interface FillSource {
  snapshot: BackupSnapshotRef;
  restic(opts?: { userns?: boolean }): Promise<ResticOps>;
}

/** The space-migration import (space-migration.md), fed from a restore point's space part instead of a live space. */
export interface SpaceImporter {
  /**
   * A new space from the files of `/spaces/<id>/` restored under `from`: a new id, the same members, apps,
   * automations and settings, its secrets re-encrypted for this node, its jobs and automations paused.
   */
  importNew(o: {
    from: string;
    source: SnapshotSpace;
    name: string;
    by: string;
    /** Written into the new space before it first starts, so nothing in it runs before someone resumes it. */
    mark: RestoredMark;
  }): Promise<{ spaceId: string }>;
  /** The same into the place of a space that was set aside: it keeps `spaceId`. */
  importInPlace(o: {
    from: string;
    source: SnapshotSpace;
    spaceId: string;
    by: string;
    mark: RestoredMark;
  }): Promise<void>;
}

/** Archiving the current space before a `replace` (spaces.archive, kept 7 days, then deleted unless restored). */
export interface SpaceArchiver {
  /** Moves the space's rows and files to a new archived space, which answers with its id, and frees `spaceId`. */
  setAside(spaceId: string, o: { name: string; keepDays: number; by: string }): Promise<{ spaceId: string }>;
  /** Undoes `setAside` when the restore after it failed. */
  putBack(asideId: string, spaceId: string): Promise<void>;
}

/** `space_settings.restored_from` (backups.md section 7.3): while `paused`, the space's jobs and automations wait. */
export interface RestoredMark {
  snapshotId: string;
  /** The restore point's time. */
  at: string;
  by: string;
  how: "files" | "new" | "replace" | "everything";
  paused: boolean;
}

export interface RestoreMarks {
  set(spaceId: string, mark: RestoredMark): void;
  /** Turns `paused` off; false when the space wasn't paused by a restore. */
  resume(spaceId: string): boolean;
  /** Spaces paused by a restore. */
  paused(): string[];
}

export interface RestoreServiceDeps {
  browser: SnapshotBrowser;
  /** The space now, or undefined when it no longer exists. */
  space(spaceId: string): RestoreSpaceInfo | undefined;
  /** Starts a stopped space and waits until its guest agent answers (a VM's `/data` is restored through it). */
  ensureRunning(spaceId: string): Promise<void>;
  /** The files of one area of a space, as the person restoring (`personId`) acts there. */
  area(space: RestoreSpaceInfo, area: Area, personId: string): AreaFiles;
  importer: SpaceImporter;
  archiver: SpaceArchiver;
  marks: RestoreMarks;
  /** Where a space's part is restored before it is imported; on the data disk, mode 0700. */
  stagingDir: string;
  /** Removes a staging folder, through the helper when it holds subordinate-uid files. */
  removeStaging(path: string): Promise<void>;
  /** The cluster database, whose `backup_restores` keeps each restore's status across restarts. */
  db: Database;
  /** This node: restores it left `running` when it stopped are marked failed at `recover`. */
  nodeId: string;
  /** Where what went wrong inside the server is written, since the person only hears that it did. */
  log?: (line: string) => void;
  clock?: () => Date;
}

export type RestoreAudit = (event: {
  action: "backup.restored";
  outcome: "success" | "failure";
  reason?: string;
  target: { type: "space"; id: string; space: string };
  details: Record<string, unknown>;
}) => void;

type RestoreView = backupRestoreTools.RestoreStatus;

/** A restore as it runs; `view` turns it into what `backups.restore.status` answers. */
interface RunState {
  id: string;
  kind: "files" | "space";
  mode?: "new" | "replace";
  snapshotId: string;
  spaceId: string;
  /** The space's name now, or the restore point's for one that is gone. */
  spaceName: string;
  state: "running" | "done" | "failed";
  step: string;
  done: number;
  total: number;
  startedBy: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  items?: { path: string; keptAs?: string }[];
  newSpaceId?: string;
  newSpaceName?: string;
  setAsideSpaceId?: string;
  personId: string;
}

/** "report (before restore).pdf", "report (before restore 2).pdf"; a folder or a name without an extension as is. */
export function beforeRestoreName(name: string, n: number, isFile: boolean): string {
  const tag = n <= 1 ? "before restore" : `before restore ${n}`;
  const dot = name.lastIndexOf(".");
  if (isFile && dot > 0) return `${name.slice(0, dot)} (${tag})${name.slice(dot)}`;
  return `${name} (${tag})`;
}

/** The first "<name> (before restore N)" beside `path` that is free. */
export async function freeBeforeRestorePath(
  path: string,
  isFile: boolean,
  exists: (p: string) => Promise<boolean>,
): Promise<string> {
  const dir = posix.dirname(path);
  const name = posix.basename(path);
  for (let n = 1; n < 1000; n++) {
    const candidate = posix.join(dir, beforeRestoreName(name, n, isFile));
    if (!(await exists(candidate))) return candidate;
  }
  throw new ApiError(
    "conflict",
    `There are too many earlier copies of ${name} beside it. Tidy them up and try again.`,
  );
}

/** "Alpha (12 Nov 2026)": a restored space's name, with the restore point's day. */
export function restoredSpaceName(name: string, at: string): string {
  const day = new Date(at).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  return `${name} (${day})`.slice(0, 80);
}

/** The paths of a files restore, checked and without one inside another. */
export function restorePaths(paths: string[]): string[] {
  const normal = [
    ...new Set(
      paths.map((p) => {
        const sp = spacePath(p);
        if (!sp.area || sp.path === `/${sp.area}`) {
          throw new ApiError(
            "invalid_input",
            `${p} is a whole area of the space. Pick files or folders in it, or restore the whole space.`,
          );
        }
        if (sp.path === "/space/.system" || sp.path.startsWith("/space/.system/")) {
          throw new ApiError("forbidden", "/space/.system is TurnPanel's own and isn't restored.");
        }
        return sp.path;
      }),
    ),
  ].sort();
  return normal.filter((p) => !normal.some((q) => q !== p && p.startsWith(`${q}/`)));
}

export class RestoreService {
  /** Restores running here now; every change to one is written to `backup_restores` too. */
  private readonly runs = new Map<string, RunState>();

  constructor(private readonly deps: RestoreServiceDeps) {}

  private now(): string {
    return (this.deps.clock?.() ?? new Date()).toISOString();
  }

  private load(restoreId: string): RunState | undefined {
    const live = this.runs.get(restoreId);
    if (live) return live;
    const r = this.deps.db.get<RestoreRow>("select * from backup_restores where id = ?", [restoreId]);
    return r ? fromRow(r) : undefined;
  }

  private save(run: RunState): void {
    this.deps.db.run(
      `insert into backup_restores (id, node_id, kind, mode, snapshot_id, space_id, space_name, state, step, done, total,
         started_by, started_at, finished_at, error, items, new_space_id, new_space_name, set_aside_space_id)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set state = excluded.state, step = excluded.step, done = excluded.done,
         finished_at = excluded.finished_at, error = excluded.error, items = excluded.items,
         new_space_id = excluded.new_space_id, new_space_name = excluded.new_space_name,
         set_aside_space_id = excluded.set_aside_space_id`,
      [
        run.id,
        this.deps.nodeId,
        run.kind,
        run.mode ?? null,
        run.snapshotId,
        run.spaceId,
        run.spaceName,
        run.state,
        run.step,
        run.done,
        run.total,
        run.startedBy,
        run.startedAt,
        run.finishedAt ?? null,
        run.error ?? null,
        run.items ? JSON.stringify(run.items) : null,
        run.newSpaceId ?? null,
        run.newSpaceName ?? null,
        run.setAsideSpaceId ?? null,
      ],
    );
  }

  /**
   * At start: restores this node left `running` were cut short by the stop. Each is marked failed; a `replace` that
   * had set the current space aside puts it back first, so nothing is lost. Their staging folders are removed.
   */
  async recover(): Promise<number> {
    const rows = this.deps.db.all<RestoreRow>(
      "select * from backup_restores where node_id = ? and state = 'running'",
      [this.deps.nodeId],
    );
    for (const row of rows) {
      const run = fromRow(row);
      let error = "TurnPanel stopped while this restore ran. Start it again.";
      if (run.setAsideSpaceId) {
        try {
          await this.deps.archiver.putBack(run.setAsideSpaceId, run.spaceId);
          run.setAsideSpaceId = undefined;
          error = `TurnPanel stopped while this restore ran, so ${run.spaceName} was put back as it was. Start the restore again.`;
        } catch (e) {
          error = `TurnPanel stopped while this restore ran. ${run.spaceName} as it was is kept in its archived copy: ${ApiError.from(e).message}`;
        }
      }
      run.state = "failed";
      run.error = error;
      run.finishedAt = this.now();
      this.save(run);
      await this.clearStaging(join(this.deps.stagingDir, `restore-${run.id}`));
    }
    return rows.length;
  }

  /** Removes a restore's staging folder; one that won't go is logged and left (the next start tries again). */
  private async clearStaging(path: string): Promise<void> {
    await this.deps
      .removeStaging(path)
      .catch((e: unknown) =>
        this.deps.log?.(
          `Couldn't remove ${path}; it is left there: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  }

  status(restoreId: string, personId: string, orgAdmin: boolean): RestoreView {
    const run = this.load(restoreId);
    // Whoever started it sees it; organization admins too. Anyone else hears it doesn't exist.
    if (!run || (run.personId !== personId && !orgAdmin)) {
      throw new ApiError("not_found", "There is no such restore.");
    }
    return view(run);
  }

  /** Settles when the restore has finished, for tests and the CLI. */
  async settled(restoreId: string): Promise<RestoreView> {
    await this.pending.get(restoreId);
    return view(this.load(restoreId) as RunState);
  }

  private readonly pending = new Map<string, Promise<void>>();

  private begin(
    run: Omit<RunState, "id" | "state" | "startedAt" | "done">,
    work: (run: RunState) => Promise<void>,
    audit: RestoreAudit,
  ): RestoreView {
    const state: RunState = {
      ...run,
      id: newId("restore"),
      state: "running",
      startedAt: this.now(),
      done: 0,
    };
    this.runs.set(state.id, state);
    this.save(state);
    // Progress is written as it goes, so a status read after a restart shows where it stopped.
    const progress = setInterval(() => this.save(state), 2000);
    progress.unref?.();
    const p = work(state)
      .then(
        () => {
          state.state = "done";
          state.step = "Done";
          state.finishedAt = this.now();
          audit({
            action: "backup.restored",
            outcome: "success",
            target: {
              type: "space",
              id: state.newSpaceId ?? state.spaceId,
              space: state.newSpaceId ?? state.spaceId,
            },
            details: details(state),
          });
        },
        (e: unknown) => {
          const err = ApiError.from(e);
          if (err.code === "internal")
            this.deps.log?.(
              `Restore ${state.id} failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
            );
          state.state = "failed";
          state.error =
            err.code === "internal" ? "The restore stopped with an error on the server." : err.message;
          state.finishedAt = this.now();
          audit({
            action: "backup.restored",
            outcome: "failure",
            reason: err.code,
            target: { type: "space", id: state.spaceId, space: state.spaceId },
            details: details(state),
          });
        },
      )
      .finally(() => {
        clearInterval(progress);
        this.save(state);
        this.runs.delete(state.id);
      });
    this.pending.set(state.id, p);
    return view(state);
  }

  /** `backups.restore.files` (section 7.2). Access was decided by the caller. */
  restoreFiles(
    o: { snapshotId: string; spaceId: string; paths: string[]; personId: string },
    audit: RestoreAudit,
  ): RestoreView {
    const { snapshot, space: source } = this.deps.browser.part(o.snapshotId, o.spaceId);
    const paths = restorePaths(o.paths);
    const live = this.deps.space(o.spaceId);
    if (!live) {
      throw new ApiError(
        "not_found",
        "That space doesn't exist any more, so its files have nowhere to go. Restore the whole space as a new one.",
      );
    }
    const items = paths.map((p) => locate(source, p) as Located);
    return this.begin(
      {
        kind: "files",
        snapshotId: o.snapshotId,
        spaceId: o.spaceId,
        spaceName: live.name,
        step: "Getting ready",
        total: items.length,
        startedBy: o.personId,
        personId: o.personId,
        items: [],
      },
      async (run) => {
        const from: FillSource = { snapshot, restic: (ro) => this.deps.browser.restic(snapshot, ro) };
        const temps = new Map<AreaFiles, string>();
        const areas = new Map<string, AreaFiles>();
        // The restore point says what each item was: a file keeps its extension in its "before restore" name.
        const kinds = new Map<string, BrowseEntry>();
        for (const item of items) {
          kinds.set(item.spacePath, await this.deps.browser.stat(o.snapshotId, o.spaceId, item.spacePath));
        }
        try {
          for (const item of items) {
            run.step = `Restoring ${item.spacePath}`;
            // A VM's data disk is reached through its guest agent, so the VM has to be running.
            if (
              item.kind === "image" ||
              (live.kind === "regular" && live.sandbox !== "container" && item.area !== "space")
            ) {
              if (!this.deps.space(o.spaceId)?.running) {
                run.step = `Starting ${live.name} to restore ${item.spacePath}`;
                await this.deps.ensureRunning(o.spaceId);
              }
            }
            const key = `${item.area}`;
            let files = areas.get(key);
            if (!files) {
              files = this.deps.area(live, item.area, o.personId);
              areas.set(key, files);
            }
            let temp = temps.get(files);
            if (!temp) {
              temp = await files.tempDir(run.id);
              temps.set(files, temp);
            }
            const restored = await files.fill(temp, item, from);
            const dest = files.target(item.spacePath);
            let keptAs: string | undefined;
            if (await files.exists(dest)) {
              const aside = await freeBeforeRestorePath(
                dest,
                kinds.get(item.spacePath)?.type === "file",
                (p) => files.exists(p),
              );
              await files.move(dest, aside);
              keptAs = posix.join(posix.dirname(item.spacePath), posix.basename(aside));
            }
            await files.move(restored, dest);
            run.items?.push(keptAs ? { path: item.spacePath, keptAs } : { path: item.spacePath });
            run.done += 1;
          }
        } finally {
          for (const [files, temp] of temps)
            await files
              .remove(temp)
              .catch((e: unknown) =>
                this.deps.log?.(
                  `Couldn't remove ${temp} after restore ${run.id}: ${e instanceof Error ? e.message : String(e)}`,
                ),
              );
        }
      },
      audit,
    );
  }

  /** `backups.restore.space` (section 7.3). Access was decided by the caller (`replace` is organization admins'). */
  restoreSpace(
    o: { snapshotId: string; spaceId: string; mode: "new" | "replace"; name?: string; personId: string },
    audit: RestoreAudit,
  ): RestoreView {
    const { snapshot, space: source } = this.deps.browser.part(o.snapshotId, o.spaceId);
    const live = this.deps.space(o.spaceId);
    if (o.mode === "replace" && !live) {
      throw new ApiError(
        "not_found",
        "That space doesn't exist any more, so there is nothing to replace. Restore it as a new space.",
      );
    }
    const name = o.name ?? restoredSpaceName(source.name, snapshot.at);
    return this.begin(
      {
        kind: "space",
        mode: o.mode,
        snapshotId: o.snapshotId,
        spaceId: o.spaceId,
        spaceName: live?.name ?? source.name,
        step: "Getting ready",
        total: o.mode === "new" ? 2 : 3,
        startedBy: o.personId,
        personId: o.personId,
      },
      async (run) => {
        // Restic reads and writes a container's subordinate-uid files only inside the user namespace.
        const restic = await this.deps.browser.restic(snapshot, { userns: source.sandbox === "container" });
        const staging = join(this.deps.stagingDir, `restore-${run.id}`);
        run.step = `Getting ${source.name} from the restore point`;
        try {
          await restic.restore(snapshot.resticId, { target: staging, include: [`/spaces/${source.id}`] });
          run.done += 1;
          const from = join(staging, "spaces", source.id);
          const markOf = (how: "new" | "replace"): RestoredMark => ({
            snapshotId: snapshot.id,
            at: snapshot.at,
            by: o.personId,
            how,
            paused: true,
          });
          const mark = (spaceId: string, how: "new" | "replace") => this.deps.marks.set(spaceId, markOf(how));
          if (o.mode === "new") {
            run.step = `Making ${name}`;
            const made = await this.deps.importer.importNew({
              from,
              source,
              name,
              by: o.personId,
              mark: markOf("new"),
            });
            run.newSpaceId = made.spaceId;
            run.newSpaceName = name;
            this.save(run);
            mark(made.spaceId, "new");
            run.done += 1;
            return;
          }
          const current = live as RestoreSpaceInfo;
          run.step = `Archiving ${current.name}`;
          const aside = await this.deps.archiver.setAside(current.id, {
            name: `${current.name} (before restore)`.slice(0, 80),
            keepDays: 7,
            by: o.personId,
          });
          run.setAsideSpaceId = aside.spaceId;
          // Written at once: a restart from here on puts the space back (recover).
          this.save(run);
          run.done += 1;
          run.step = `Putting the restore point in place of ${current.name}`;
          try {
            await this.deps.importer.importInPlace({
              from,
              source,
              spaceId: current.id,
              by: o.personId,
              mark: markOf("replace"),
            });
          } catch (e) {
            // Nothing is lost: the archived space goes back where it was.
            await this.deps.archiver.putBack(aside.spaceId, current.id);
            run.setAsideSpaceId = undefined;
            throw e;
          }
          mark(current.id, "replace");
          run.done += 1;
        } finally {
          await this.clearStaging(staging);
        }
      },
      audit,
    );
  }

  /** `backups.restore.resume`: starts a restored space's jobs and automations again. */
  resume(spaceIds: string[]): string[] {
    return spaceIds.filter((id) => this.deps.marks.resume(id));
  }

  /** Every space a restore left paused. */
  resumeAll(): string[] {
    return this.resume(this.deps.marks.paused());
  }
}

interface RestoreRow {
  id: string;
  kind: "files" | "space";
  mode: "new" | "replace" | null;
  snapshot_id: string;
  space_id: string;
  space_name: string;
  state: "running" | "done" | "failed";
  step: string;
  done: number;
  total: number;
  started_by: string;
  started_at: string;
  finished_at: string | null;
  error: string | null;
  items: string | null;
  new_space_id: string | null;
  new_space_name: string | null;
  set_aside_space_id: string | null;
}

function fromRow(r: RestoreRow): RunState {
  return {
    id: r.id,
    kind: r.kind,
    ...(r.mode ? { mode: r.mode } : {}),
    snapshotId: r.snapshot_id,
    spaceId: r.space_id,
    spaceName: r.space_name,
    state: r.state,
    step: r.step,
    done: r.done,
    total: r.total,
    startedBy: r.started_by,
    personId: r.started_by,
    startedAt: r.started_at,
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.items ? { items: JSON.parse(r.items) as { path: string; keptAs?: string }[] } : {}),
    ...(r.new_space_id ? { newSpaceId: r.new_space_id } : {}),
    ...(r.new_space_name ? { newSpaceName: r.new_space_name } : {}),
    ...(r.set_aside_space_id ? { setAsideSpaceId: r.set_aside_space_id } : {}),
  };
}

function details(run: RunState): Record<string, unknown> {
  return {
    kind: run.kind,
    snapshotId: run.snapshotId,
    ...(run.mode ? { mode: run.mode } : {}),
    ...(run.items
      ? { paths: run.items.map((i) => i.path), keptAside: run.items.filter((i) => i.keptAs).length }
      : {}),
    ...(run.newSpaceId ? { newSpaceId: run.newSpaceId } : {}),
    ...(run.setAsideSpaceId ? { setAsideSpaceId: run.setAsideSpaceId } : {}),
  };
}

function view(run: RunState): RestoreView {
  const kept = run.items?.flatMap((i) => (i.keptAs ? [i.keptAs] : [])) ?? [];
  return {
    restoreId: run.id,
    kind: run.kind,
    ...(run.mode ? { mode: run.mode } : {}),
    snapshotId: run.snapshotId,
    spaceId: run.spaceId,
    state: run.state,
    phase: run.state === "running" ? run.step : null,
    filesDone: run.done,
    filesTotal: run.total,
    bytesDone: 0,
    bytesTotal: null,
    error: run.error ?? null,
    startedBy: run.startedBy,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt ?? null,
    ...(run.items ? { items: run.items.map((i) => ({ ...i })) } : {}),
    result:
      run.state !== "done"
        ? null
        : {
            spaceId: run.newSpaceId ?? run.spaceId,
            spaceName: run.newSpaceName ?? run.spaceName,
            ...(run.kind === "files" ? { keptBeside: kept } : {}),
            ...(run.setAsideSpaceId ? { setAsideSpaceId: run.setAsideSpaceId } : {}),
          },
  };
}
