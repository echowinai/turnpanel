import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { backupTools } from "@turnpanel/api";

/**
 * What a restore point holds and where (backups.md section 4). Core is the only code that knows the data folder's
 * layout, so this is the one place that turns it into the snapshot's:
 *
 *   /manifest.json
 *   /org/cluster.db                         the cluster database (a consistent copy)
 *   /org/<entry>                            every other top-level entry of the data folder that is the organization's
 *                                           (node/ without its add-on, run state and old logs, audit/, the config
 *                                           file, ...), with the audit index as a copy
 *   /org/.node-secret-key                   the node secret key file, when the install keeps one outside the data folder
 *   /spaces/<id>/space.db                   the space's database (a copy)
 *   /spaces/<id>/apps/<appId>.sqlite        each app's database (a copy), beside apps/<appId>.build/
 *   /spaces/<id>/folder/                    `/space`
 *   /spaces/<id>/disks/data/                `/data` of a container space (its data folder; `/work` is its work/)
 *   /spaces/<id>/disks/data.img             a VM space's data disk image (sparse)
 *   /spaces/<id>/work/, /spaces/<id>/home/  `/work` and the homes of Computer and local spaces
 *   /spaces/<id>/srv/                       `/srv/turnpanel`, for Computer on a server
 *   /shares/<spaceId>/<shareId>/            a shared host folder whose "Back up this folder" is on
 *
 * This is the layout backups.md section 4 settles ("Paths in a snapshot"), the restore side's too.
 * Paths a space's people see map to the snapshot through `spacePaths` (and the manifest's `spaces[].paths`), so
 * browsing and restoring never show host paths.
 */

export type SpaceKind = "regular" | "super" | "local" | "director";
export type LayoutSandbox = "vm" | "container" | "host";

export interface LayoutSpace {
  id: string;
  name: string;
  kind: SpaceKind;
  /** `host` for Computer and local spaces, which run on the host. */
  sandbox: LayoutSandbox;
  icon: string | null;
  /** The host folder holding the space's database, `folder/` and disks. */
  dir: string;
}

export interface LayoutShare {
  spaceId: string;
  shareId: string;
  name: string;
  path: string;
}

export interface LayoutInput {
  dataDir: string;
  spaces: LayoutSpace[];
  /** The node secret key file when it is outside the data folder (`/etc/turnpanel/secret.key`). */
  secretKeyFile?: string | undefined;
  /** `/srv/turnpanel`, when it exists, for Computer. */
  srvFolder?: string | undefined;
  shares?: LayoutShare[];
  now: Date;
}

/** A file or folder restic reads, at `as` (relative to the snapshot's root). */
export interface LayoutEntry {
  path: string;
  as: string;
  kind: "dir" | "file";
  spaceId: string | null;
}

export interface LayoutDatabase {
  /** The live file. */
  path: string;
  /** Where its copy goes in the snapshot. */
  as: string;
  spaceId: string | null;
}

export interface Layout {
  entries: LayoutEntry[];
  databases: LayoutDatabase[];
  /** Host paths inside the entries that are left out (live database files, run state, old logs). */
  exclude: string[];
  /** What is left out, in words. */
  excluded: string[];
  spaces: {
    space: LayoutSpace;
    /** The space's own paths to snapshot folders (`/space` -> `spaces/<id>/folder`). */
    paths: Record<string, string>;
    /** Its snapshot files that aren't one of its paths (the database, the disk image). */
    files: string[];
    /** The space's own paths to host paths. */
    hostPaths: Record<string, string>;
  }[];
  shares: LayoutShare[];
}

/** Top-level entries of the data folder that aren't the organization's to back up (backups.md section 4). */
export const DATA_EXCLUDED = new Set([
  "spaces",
  "super",
  "images",
  "models",
  "run",
  "runtime",
  "cache",
  "tmp",
  "incoming",
  "backups",
  "backup-staging",
  "update",
  // A move's own repositories (migration.md section 4.1): taken into the move's snapshot they made it copy itself, and
  // every earlier move's too (found 2026-11-14: a 22 MB organization moved as 1.7 GB, with restic's files half
  // written).
  "move",
]);

/** Inside `node/`: the add-on's binaries, this node's run state and problem reports are not kept. */
const NODE_EXCLUDED = ["addon", "run", "reports"];

const LOG_DAYS = 7;
const DAY = 86_400_000;

const SQLITE_SIDE_FILES = ["-wal", "-shm", "-journal"];

/** A manifest's path for a space's own path: a snapshot folder, or a VM's `/data` inside its disk image. */
export type ManifestPath = string | { image: string };

export function snapshotSpaceRoot(spaceId: string): string {
  return `spaces/${spaceId}`;
}

/** The snapshot folders for a space's own paths, from its kind and sandbox. */
export function spacePaths(spaceId: string, sandbox: LayoutSandbox, hasSrv = false): Record<string, string> {
  const root = snapshotSpaceRoot(spaceId);
  const paths: Record<string, string> = { "/space": `${root}/folder` };
  if (sandbox === "container") paths["/data"] = `${root}/disks/data`;
  if (sandbox === "host") {
    paths["/work"] = `${root}/work`;
    paths["/home"] = `${root}/home`;
  }
  if (hasSrv) paths["/srv/turnpanel"] = `${root}/srv`;
  return paths;
}

/**
 * Where a path a space's people see (`/space/notes.md`) is in a restore point (`/spaces/<id>/folder/notes.md`), from
 * the manifest's entry for the space. Undefined for a path the restore point can't show (a VM's `/data`, which is
 * inside its disk image, or anything outside the space's paths).
 */
export function snapshotPathFor(
  space: { paths: Record<string, ManifestPath> },
  path: string,
): string | undefined {
  const clean = path.replace(/\/+$/, "") || "/";
  const roots = Object.keys(space.paths).sort((a, b) => b.length - a.length);
  for (const root of roots) {
    const value = space.paths[root];
    if (typeof value !== "string") continue;
    if (clean === root || clean.startsWith(`${root}/`)) {
      return `/${value.replace(/^\/+/, "")}${clean.slice(root.length)}`;
    }
  }
  return undefined;
}

/** The reverse: a snapshot path back to the space's own path, or undefined when it isn't one of them. */
export function spacePathFor(
  space: { paths: Record<string, ManifestPath> },
  snapshotPath: string,
): string | undefined {
  const clean = snapshotPath.replace(/^\/+/, "").replace(/\/+$/, "");
  for (const [root, value] of Object.entries(space.paths)) {
    if (typeof value !== "string") continue;
    const folder = value.replace(/^\/+/, "");
    if (clean === folder || clean.startsWith(`${folder}/`)) return `${root}${clean.slice(folder.length)}`;
  }
  return undefined;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** The whole layout of one run, read from the data folder as it is now. */
export function buildLayout(input: LayoutInput): Layout {
  const { dataDir } = input;
  const entries: LayoutEntry[] = [];
  const databases: LayoutDatabase[] = [];
  const exclude: string[] = [];
  const excluded = [
    "base images (images/)",
    "run state (run/)",
    "the add-on's binaries (node/addon/)",
    "models (models/; the model list is kept, so a restore downloads them again)",
    "caches",
    "TurnPanel's own export files (backups/)",
    "moves' own repositories (move/)",
    `logs older than ${LOG_DAYS} days`,
  ];

  // The organization.
  const clusterDb = join(dataDir, "cluster.db");
  if (isFile(clusterDb)) databases.push({ path: clusterDb, as: "org/cluster.db", spaceId: null });
  let top: string[] = [];
  try {
    top = readdirSync(dataDir).sort();
  } catch {
    top = [];
  }
  for (const name of top) {
    if (DATA_EXCLUDED.has(name) || name.startsWith(".")) continue;
    if (name === "cluster.db" || SQLITE_SIDE_FILES.some((s) => name === `cluster.db${s}`)) continue;
    const full = join(dataDir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) entries.push({ path: full, as: `org/${name}`, kind: "dir", spaceId: null });
    else if (st.isFile()) entries.push({ path: full, as: `org/${name}`, kind: "file", spaceId: null });
  }
  const nodeDir = join(dataDir, "node");
  for (const n of NODE_EXCLUDED) if (existsSync(join(nodeDir, n))) exclude.push(join(nodeDir, n));
  exclude.push(...oldLogs(join(nodeDir, "logs"), input.now));
  // Each node's audit index is a database: copied, the live file left out.
  const auditDir = join(dataDir, "audit");
  if (isDir(auditDir)) {
    for (const node of readdirSync(auditDir).sort()) {
      const index = join(auditDir, node, "index.sqlite");
      if (!isFile(index)) continue;
      databases.push({ path: index, as: `org/audit/${node}/index.sqlite`, spaceId: null });
      exclude.push(index, ...SQLITE_SIDE_FILES.map((s) => `${index}${s}`));
    }
  }
  if (input.secretKeyFile && isFile(input.secretKeyFile) && !input.secretKeyFile.startsWith(`${dataDir}/`)) {
    entries.push({ path: input.secretKeyFile, as: "org/.node-secret-key", kind: "file", spaceId: null });
  }

  // Each space.
  const spaces: Layout["spaces"] = [];
  for (const space of input.spaces) {
    const root = snapshotSpaceRoot(space.id);
    const hostPaths: Record<string, string> = {};
    const files: string[] = [];
    const add = (path: string, as: string, kind: "dir" | "file") =>
      entries.push({ path, as: `${root}/${as}`, kind, spaceId: space.id });
    const spaceDb = join(space.dir, "space.db");
    if (isFile(spaceDb)) {
      databases.push({ path: spaceDb, as: `${root}/space.db`, spaceId: space.id });
      files.push(`${root}/space.db`);
    }
    const folder = join(space.dir, "folder");
    if (isDir(folder)) {
      add(folder, "folder", "dir");
      hostPaths["/space"] = folder;
    }
    const apps = join(space.dir, "apps");
    if (isDir(apps)) {
      for (const name of readdirSync(apps).sort()) {
        const full = join(apps, name);
        if (name.endsWith(".sqlite") && isFile(full)) {
          databases.push({ path: full, as: `${root}/apps/${name}`, spaceId: space.id });
          files.push(`${root}/apps/${name}`);
        } else if (name.endsWith(".build") && isDir(full)) {
          add(full, `apps/${name}`, "dir");
        }
      }
    }
    if (space.sandbox === "container") {
      const data = join(space.dir, "disks", "data");
      if (isDir(data)) {
        add(data, "disks/data", "dir");
        hostPaths["/data"] = data;
      }
    } else if (space.sandbox === "vm") {
      const image = join(space.dir, "disks", "data.img");
      if (isFile(image)) {
        add(image, "disks/data.img", "file");
        files.push(`${root}/disks/data.img`);
      }
    } else {
      for (const [sub, own] of [
        ["work", "/work"],
        ["home", "/home"],
      ] as const) {
        const p = join(space.dir, sub);
        if (isDir(p)) {
          add(p, sub, "dir");
          hostPaths[own] = p;
        }
      }
    }
    let hasSrv = false;
    if (space.kind === "super" && input.srvFolder && isDir(input.srvFolder)) {
      add(input.srvFolder, "srv", "dir");
      hostPaths["/srv/turnpanel"] = input.srvFolder;
      hasSrv = true;
    }
    const paths = Object.fromEntries(
      Object.entries(spacePaths(space.id, space.sandbox, hasSrv)).filter(([own]) => hostPaths[own]),
    );
    spaces.push({ space, paths, files, hostPaths });
  }

  const shares = (input.shares ?? []).filter((s) => isDir(s.path));
  for (const s of shares)
    entries.push({ path: s.path, as: `shares/${s.spaceId}/${s.shareId}`, kind: "dir", spaceId: s.spaceId });

  // A database's side files are never read live, wherever it is.
  for (const db of databases) exclude.push(...SQLITE_SIDE_FILES.map((s) => `${db.path}${s}`), db.path);
  return { entries, databases, exclude: [...new Set(exclude)], excluded, spaces, shares };
}

function oldLogs(dir: string, now: Date): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(d, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (now.getTime() - st.mtimeMs > LOG_DAYS * DAY) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

/** `turnpanel backup paths --json` (backups.md section 4). */
export function pathsView(layout: Layout): backupTools.BackupPathsView {
  return {
    include: layout.entries.map((e) => ({ path: e.path, as: e.as })),
    exclude: layout.exclude,
    databases: layout.databases.map((d) => ({ path: d.path, as: d.as, spaceId: d.spaceId })),
    spaces: layout.spaces.map((s) => ({
      id: s.space.id,
      name: s.space.name,
      kind: s.space.kind,
      sandbox: s.space.sandbox,
      paths: s.hostPaths,
    })),
  };
}
