import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { ApiError, newId, spaceTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import type { SpaceRecord, SpaceStore } from "./space-store.js";

/** Folders that hold the system itself, per OS. A share of one of them or anything inside is refused. */
const SYSTEM_FOLDERS: Record<"posix" | "win32", readonly string[]> = {
  posix: [
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/root",
    "/System",
    "/Library",
    "/private/etc",
  ],
  win32: ["c:\\windows", "c:\\program files", "c:\\program files (x86)", "c:\\programdata"],
};

export interface ShareCheckOptions {
  dataDir: string;
  home: string;
  platform?: NodeJS.Platform;
}

const inside = (child: string, parent: string, caseless: boolean): boolean => {
  const c = caseless ? child.toLowerCase() : child;
  const p = caseless ? parent.toLowerCase() : parent;
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
};

const forbidden = (real: string, why: string): ApiError =>
  new ApiError(
    "forbidden",
    `${real} can't be shared: ${why}. Share a folder of its own, such as a project folder.`,
  );

/**
 * space-runtime.md section 5: the share's real path (symbolic links resolved) must be a folder that is not the
 * file system root or a system folder; the VM helper refuses those too. The home folder and the folders that hold
 * it, TurnPanel's data folder and everything inside it, and a folder that holds the data folder are risky rather
 * than refused (decided 2026-10-31): an organization admin may share one after confirming the risk
 * (`acknowledgeRisk`), which `shareRisk` describes. This throws only for what can't be shared at all.
 */
export function checkShare(hostPath: string, o: ShareCheckOptions): string {
  if (!isAbsolute(hostPath))
    throw new ApiError(
      "invalid_input",
      `Give the full path of the folder, such as ${o.platform === "win32" ? "D:\\Projects\\site" : "/Users/sam/Projects/site"}.`,
    );
  let real: string;
  try {
    real = realpathSync(resolve(hostPath));
  } catch {
    throw new ApiError("not_found", `There is no folder at ${hostPath} on the host. Check the path.`);
  }
  if (!statSync(real).isDirectory())
    throw new ApiError("invalid_input", `${hostPath} is a file. Share the folder that holds it.`);
  const why = shareRefusal(real, o);
  if (why) throw forbidden(real, why);
  return real;
}

/** Why a real folder path can't be shared at all, as a clause after "can't be shared:", or null when it can. */
export function shareRefusal(real: string, o: ShareCheckOptions): string | null {
  const platform = o.platform ?? process.platform;
  const caseless = platform === "win32" || platform === "darwin";
  const family = platform === "win32" ? "win32" : "posix";
  const parsedRoot = real.slice(0, real.indexOf(sep) + 1);
  if (real === parsedRoot || /^[A-Za-z]:\\?$/.test(real)) return "it is the root of the file system";
  for (const system of SYSTEM_FOLDERS[family])
    if (inside(real, system, caseless)) return "it is a system folder";
  return null;
}

/**
 * What a space could reach through this folder that it shouldn't lightly: the home folder's keys, or TurnPanel's
 * own databases and every space's files. Null when there is nothing of the kind. Only an organization admin may
 * share such a folder, after confirming this (space-runtime.md section 5).
 */
export function shareRisk(real: string, o: ShareCheckOptions): string | null {
  const platform = o.platform ?? process.platform;
  const caseless = platform === "win32" || platform === "darwin";
  const tryReal = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const same = (a: string, b: string): boolean => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);
  const data = tryReal(o.dataDir);
  const reachesData =
    "The space could read and change TurnPanel's own databases, its stored secrets and every space's files.";
  if (same(real, data)) return `It is TurnPanel's own data folder. ${reachesData}`;
  if (inside(real, data, caseless))
    return `It is inside TurnPanel's own data folder, and a space can reach the folders beside a share. ${reachesData}`;
  if (inside(data, real, caseless)) return `It holds TurnPanel's own data folder. ${reachesData}`;
  const home = tryReal(o.home);
  if (same(real, home))
    return "It is your home folder: the space could read your keys and everything else in it.";
  if (inside(home, real, caseless))
    return "It holds your home folder: the space could read your keys and everything else in it.";
  return null;
}

const MAX_HOST_ENTRIES = 500;

/**
 * Lists the sub-folders of a host folder for the share picker (`host.folders.list`). Names only. System folders
 * and TurnPanel's data folder are neither listed nor opened; folders that can be browsed but not shared (the
 * root, the home folder and its ancestors) say so with `shareable: false`.
 */
export function listHostDirectory(
  input: { path?: string | undefined; showHidden?: boolean | undefined },
  o: ShareCheckOptions,
): {
  path: string;
  parent: string | null;
  shareable: boolean;
  notShareable?: string;
  roots: { label: string; path: string }[];
  entries: { name: string; path: string; shareable: boolean; risk?: string }[];
  truncated: boolean;
  risk?: string;
} {
  const platform = o.platform ?? process.platform;
  const caseless = platform === "win32" || platform === "darwin";
  const tryReal = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const systems = SYSTEM_FOLDERS[platform === "win32" ? "win32" : "posix"];
  // Only system folders stay out of the picker. TurnPanel's data folder can be browsed (on a Linux server it is
  // also the service account's home, where the picker starts) and shared with a confirmation.
  const blocked = (real: string): string | null =>
    systems.some((s) => inside(real, s, caseless)) ? "it is a system folder" : null;
  const shareable = (real: string): boolean => {
    try {
      checkShare(real, o);
      return true;
    } catch {
      return false;
    }
  };
  const target = input.path ?? o.home;
  if (!isAbsolute(target))
    throw new ApiError(
      "invalid_input",
      "Give the full path of the folder, or leave it out to start at home.",
    );
  let real: string;
  try {
    real = realpathSync(resolve(target));
  } catch {
    throw new ApiError("not_found", `There is no folder at ${target} on the host.`);
  }
  if (!statSync(real).isDirectory())
    throw new ApiError("invalid_input", `${target} is a file. Choose a folder.`);
  const why = blocked(real);
  if (why) throw forbidden(real, why);
  let dirents: import("node:fs").Dirent[];
  try {
    dirents = readdirSync(real, { withFileTypes: true });
  } catch {
    throw new ApiError(
      "forbidden",
      `TurnPanel can't open ${real}: the host doesn't let it read that folder.`,
    );
  }
  const entries: { name: string; path: string; shareable: boolean; risk?: string }[] = [];
  for (const d of dirents) {
    if (!input.showHidden && d.name.startsWith(".")) continue;
    const full = join(real, d.name);
    if (d.isSymbolicLink()) {
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
    } else if (!d.isDirectory()) continue;
    const entryReal = d.isSymbolicLink() ? tryReal(full) : full;
    if (blocked(entryReal) || blocked(full)) continue;
    const risk = shareRisk(entryReal, o);
    entries.push({ name: d.name, path: full, shareable: shareable(full), ...(risk ? { risk } : {}) });
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const parentDir = dirname(real);
  const parent = parentDir === real || blocked(parentDir) ? null : parentDir;
  const roots: { label: string; path: string }[] = [{ label: "Home", path: tryReal(o.home) }];
  const extra: [string, string][] =
    platform === "win32"
      ? "CDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((l) => [`${l}:`, `${l}:\\`])
      : platform === "darwin"
        ? [["Volumes", "/Volumes"]]
        : [
            ["mnt", "/mnt"],
            ["media", "/media"],
          ];
  for (const [label, path] of extra) if (existsSync(path)) roots.push({ label, path });
  const refusal = shareRefusal(real, o);
  const risk = refusal ? null : shareRisk(real, o);
  return {
    path: real,
    parent,
    shareable: refusal === null,
    ...(refusal ? { notShareable: refusal } : {}),
    ...(risk ? { risk } : {}),
    roots,
    entries: entries.slice(0, MAX_HOST_ENTRIES),
    truncated: entries.length > MAX_HOST_ENTRIES,
  };
}

type HostFolder = spaceTools.HostFolder;

const MOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

function mountNameFor(real: string): string {
  const clean = basename(real)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 32);
  return clean && clean !== "space" ? clean : "folder";
}

interface Row {
  id: string;
  host_path: string;
  mount_name: string;
  mode: "ro" | "rw";
  added_by: string | null;
  added_at: string;
}

const toFolder = (r: Row): HostFolder => ({
  id: r.id,
  hostPath: r.host_path,
  mountName: r.mount_name,
  mode: r.mode,
  addedBy: r.added_by,
  addedAt: r.added_at,
});

export interface FolderDeps {
  store: SpaceStore;
  dataDir: string;
  home: string;
  db(spaceId: string): Database;
  /** Restarts the space's VM so the share list applies (space-runtime.md section 5). Not called when it isn't running. */
  restart(space: SpaceRecord): Promise<void>;
  isRunning(spaceId: string): boolean;
  platform?: NodeJS.Platform;
  clock?: () => Date;
}

/** The host folders shared into a space (`host_folders`). The runtime gets them through `SpaceSpec.folders`. */
export class SpaceFolders {
  constructor(private readonly d: FolderDeps) {}

  list(spaceId: string): HostFolder[] {
    return this.d.db(spaceId).all<Row>("select * from host_folders order by added_at, id").map(toFolder);
  }

  /** What the runtime mounts. */
  spec(spaceId: string): { hostPath: string; mountName: string; readOnly: boolean }[] {
    return this.list(spaceId).map((f) => ({
      hostPath: f.hostPath,
      mountName: f.mountName,
      readOnly: f.mode === "ro",
    }));
  }

  async add(
    spaceId: string,
    input: { hostPath: string; mountName?: string | undefined; mode: "ro" | "rw" },
    by: string,
  ): Promise<HostFolder> {
    const space = this.d.store.require(spaceId);
    if (space.kind === "super" || space.kind === "local")
      throw new ApiError(
        "conflict",
        `${space.kind === "super" ? space.name : "A local space"} runs on the host, so it already reaches the host's folders.`,
      );
    const real = checkShare(input.hostPath, {
      dataDir: this.d.dataDir,
      home: this.d.home,
      ...(this.d.platform ? { platform: this.d.platform } : {}),
    });
    const db = this.d.db(spaceId);
    const existing = this.list(spaceId);
    if (existing.some((f) => f.hostPath === real))
      throw new ApiError("conflict", `${real} is already shared with this space.`);
    let name = input.mountName ?? mountNameFor(real);
    if (!MOUNT_NAME.test(name) || name === "space")
      throw new ApiError(
        "invalid_input",
        `"${name}" can't be a folder name inside the space. Use letters, digits, dots, dashes and underscores, and not "space".`,
      );
    if (input.mountName === undefined) {
      const base = name;
      for (let n = 2; existing.some((f) => f.mountName === name); n++) name = `${base.slice(0, 29)}-${n}`;
    } else if (existing.some((f) => f.mountName === name)) {
      throw new ApiError("conflict", `A folder named ${name} is already shared. Choose another name.`);
    }
    const id = newId("folder");
    db.run(
      "insert into host_folders (id, host_path, mount_name, mode, added_by, added_at) values (?, ?, ?, ?, ?, ?)",
      [id, real, name, input.mode, by, (this.d.clock?.() ?? new Date()).toISOString()],
    );
    try {
      await this.apply(space);
    } catch (err) {
      // The share the VM refused must not stay in the list, or the space could never start again.
      db.run("delete from host_folders where id = ?", [id]);
      await this.apply(space).catch(() => {});
      throw err;
    }
    return toFolder(db.get<Row>("select * from host_folders where id = ?", [id]) as Row);
  }

  async remove(spaceId: string, folderId: string): Promise<HostFolder> {
    const space = this.d.store.require(spaceId);
    const db = this.d.db(spaceId);
    const row = db.get<Row>("select * from host_folders where id = ?", [folderId]);
    if (!row) throw new ApiError("not_found", "That folder isn't shared with this space.");
    db.run("delete from host_folders where id = ?", [folderId]);
    await this.apply(space);
    return toFolder(row);
  }

  private async apply(space: SpaceRecord): Promise<void> {
    if (this.d.isRunning(space.id)) await this.d.restart(space);
  }
}

export function registerFolderTools(
  registry: ToolRegistry,
  deps: {
    folders: SpaceFolders;
    browse?: ShareCheckOptions;
    /** Whether a person is a workspace admin, the only ones who may share a risky folder (`shareRisk`). */
    isWorkspaceAdmin?: (personId: string) => boolean;
    /** False when the deployment closes the host (`host_access`): its folders are neither listed nor shared. */
    hostAccess?: () => boolean;
  },
): void {
  const browse = deps.browse;
  const closed = () => deps.hostAccess?.() === false;
  const refuse = () =>
    new ApiError(
      "forbidden",
      "This computer runs every space in a sandbox and keeps its own folders to itself, so none can be shared into a space.",
    );
  if (browse)
    registry.implement(spaceTools.hostFoldersList, (input) => {
      if (closed()) throw refuse();
      return listHostDirectory(input, browse);
    });
  registry.implement(spaceTools.spaceFoldersList, (_input, ctx) => ({
    items: deps.folders.list(ctx.spaceId as string),
    sharing: !closed(),
  }));
  registry.implement(spaceTools.spaceFoldersAdd, async (input, ctx) => {
    if (closed()) throw refuse();
    const spaceId = ctx.spaceId as string;
    const personId = ctx.principal.personId;
    const risk = deps.browse ? shareRisk(checkShare(input.hostPath, deps.browse), deps.browse) : null;
    if (risk && deps.isWorkspaceAdmin && !(personId && deps.isWorkspaceAdmin(personId)))
      throw new ApiError("forbidden", `${risk} Only an organization admin can share it.`);
    if (risk && !input.acknowledgeRisk)
      throw new ApiError("conflict", `${risk} Confirm that you want to share it anyway.`, {
        reason: "risk_unacknowledged",
        risk,
      });
    const folder = await deps.folders.add(spaceId, input, ctx.principal.personId ?? "unknown");
    ctx.audit({
      action: "space.folder_shared",
      outcome: "success",
      target: { type: "space", id: spaceId },
      details: {
        hostPath: folder.hostPath,
        mountName: folder.mountName,
        mode: folder.mode,
        ...(risk ? { riskAcknowledged: true } : {}),
      },
    });
    return folder;
  });
  registry.implement(spaceTools.spaceFoldersRemove, async (input, ctx) => {
    const spaceId = ctx.spaceId as string;
    const folder = await deps.folders.remove(spaceId, input.folderId);
    ctx.audit({
      action: "space.folder_unshared",
      outcome: "success",
      target: { type: "space", id: spaceId },
      details: { hostPath: folder.hostPath, mountName: folder.mountName },
    });
    return { ok: true as const };
  });
}
