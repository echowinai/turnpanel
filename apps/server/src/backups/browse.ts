import { posix } from "node:path";
import type { Readable } from "node:stream";
import { ApiError } from "@turnpanel/api";
import type { ResticNode } from "./restic.js";
import type { BackupSnapshotRef, BackupsStore, ResticFactory, ResticOps, SnapshotSpace } from "./store.js";

/**
 * Browsing a restore point (backups.md section 7.1): a space's own paths (`/space`, `/data`, `/work`) mapped to where
 * the snapshot holds them (`/spaces/<id>/...`), listed with `restic ls`, cached per snapshot (a snapshot never
 * changes), and opened for download with `restic dump`. A VM's `/data` is its disk image in the snapshot, read with
 * a `DiskImageReader`.
 */

/** Sockets, devices and pipes are left out of listings: they can't be downloaded or restored. */
export type EntryType = "file" | "dir" | "symlink";

export interface BrowseEntry {
  name: string;
  type: EntryType;
  size: number;
  mtime: string;
  /** As `ls -l` shows it: "-rw-r--r--". */
  mode: string;
}

/** "drwxr-xr-x" from a type and permission bits (setuid, setgid and sticky as ls shows them). */
export function modeString(type: EntryType, mode: number): string {
  const bit = (b: number, c: string) => (mode & b ? c : "-");
  const x = (b: number, special: number, set: string, unset: string) =>
    mode & special ? (mode & b ? set : unset) : bit(b, "x");
  return (
    (type === "dir" ? "d" : type === "symlink" ? "l" : "-") +
    bit(0o400, "r") +
    bit(0o200, "w") +
    x(0o100, 0o4000, "s", "S") +
    bit(0o040, "r") +
    bit(0o020, "w") +
    x(0o010, 0o2000, "s", "S") +
    bit(0o004, "r") +
    bit(0o002, "w") +
    x(0o001, 0o1000, "t", "T")
  );
}

/** Restic's `mode` is Go's FileMode: permissions in the low 9 bits, setuid, setgid and sticky as high flags. */
function goMode(mode: number): number {
  const setuid = 1 << 23;
  const setgid = 1 << 22;
  const sticky = 1 << 20;
  // JavaScript's bit operators are 32-bit signed; FileMode's type bits sit above them, so read the flags by division.
  const flag = (f: number) => Math.floor(mode / f) % 2 === 1;
  return (
    (mode % 0o1000) | (flag(setuid) ? 0o4000 : 0) | (flag(setgid) ? 0o2000 : 0) | (flag(sticky) ? 0o1000 : 0)
  );
}

/** Where a space path is in a snapshot: a path in its tree, or a path inside a disk image the tree holds. */
export type Located =
  | { kind: "tree"; area: Area; spacePath: string; snapshotPath: string }
  | { kind: "image"; area: Area; spacePath: string; image: string; inner: string };

export type Area = "space" | "data" | "work";

const AREAS: Record<Area, string> = { space: "/space", data: "/data", work: "/work" };

/** The space's own path, normalized; refuses anything that isn't under one of its areas. */
export function spacePath(path: string): { area: Area | undefined; path: string } {
  if (!path.startsWith("/")) {
    throw new ApiError("invalid_input", "Give a path in the space, such as /space/notes or /work/app.");
  }
  const normal = posix.normalize(path).replace(/\/+$/, "") || "/";
  if (normal === "/") return { area: undefined, path: "/" };
  for (const [area, root] of Object.entries(AREAS) as [Area, string][]) {
    if (normal === root || normal.startsWith(`${root}/`)) return { area, path: normal };
  }
  throw new ApiError(
    "invalid_input",
    `${path} isn't a path a restore point holds. Restore points hold /space, /data and /work.`,
  );
}

/** Which areas a space of this kind has, and where each is in the snapshot (backups.md section 4). */
export function areasOf(space: SnapshotSpace): Partial<Record<Area, string | { image: string }>> {
  const base = `/spaces/${space.id}`;
  const given = space.paths ?? {};
  const pick = (area: Area, fallback: string | { image: string } | undefined) => {
    const p = given[AREAS[area]];
    return p ?? fallback;
  };
  const out: Partial<Record<Area, string | { image: string }>> = {};
  const host = space.kind === "super" || space.kind === "local" || space.kind === "director";
  const vm = !host && space.sandbox !== "container";
  const set = (area: Area, v: string | { image: string } | undefined) => {
    if (v !== undefined) out[area] = v;
  };
  set("space", pick("space", `${base}/folder`));
  if (host) {
    set("work", pick("work", `${base}/work`));
    set("data", given["/data"]);
  } else if (vm) {
    const image = pick("data", { image: `${base}/disks/data.img` });
    set("data", image);
    // In a VM, /work is the data disk's work folder (base-image.md section 2).
    const work = given["/work"];
    set("work", work ?? (typeof image === "object" ? { image: image.image } : `${image}/work`));
  } else {
    const data = pick("data", `${base}/disks/data`);
    set("data", data);
    set("work", given["/work"] ?? (typeof data === "object" ? { image: data.image } : `${data}/work`));
  }
  return out;
}

/** Maps a space path to the snapshot. `/work` in a VM is `/work` inside its data image. */
export function locate(space: SnapshotSpace, path: string): Located | undefined {
  const sp = spacePath(path);
  if (!sp.area) return undefined;
  const where = areasOf(space)[sp.area];
  if (where === undefined) {
    throw new ApiError("not_found", `${AREAS[sp.area]} isn't in this restore point for ${space.name}.`);
  }
  const rest = sp.path.slice(AREAS[sp.area].length);
  if (typeof where === "string") {
    return { kind: "tree", area: sp.area, spacePath: sp.path, snapshotPath: `${where}${rest}` };
  }
  const inner = sp.area === "work" && !space.paths?.["/work"] ? `/work${rest}` : rest || "/";
  return { kind: "image", area: sp.area, spacePath: sp.path, image: where.image, inner: inner || "/" };
}

/** Reads files inside a disk image a snapshot holds (a VM's `data.img`). */
export interface DiskImageReader {
  list(ref: ImageRef, inner: string): Promise<BrowseEntry[]>;
  /** A file's bytes, or a folder as a tar. */
  open(ref: ImageRef, inner: string, as: "file" | "tar"): Promise<Readable>;
}

export interface ImageRef {
  snapshot: BackupSnapshotRef;
  restic: ResticOps;
  /** The image's path in the snapshot. */
  image: string;
}

export interface SnapshotBrowserDeps {
  store: BackupsStore;
  restic: ResticFactory;
  images?: DiskImageReader;
  /** Folders kept in the listing cache, across snapshots. */
  cacheSize?: number;
}

/** What a download serves (backups.md section 7.1). */
export interface Opened {
  name: string;
  /** `file` is the file's bytes; `zip` and `tar` a folder. */
  as: "file" | "zip" | "tar";
  size?: number;
  body: Readable;
}

export class SnapshotBrowser {
  /** `<snapshotId>\n<dir>` to its entries; a snapshot never changes, so entries never go stale. */
  private readonly cache = new Map<string, Promise<ResticNode[]>>();

  constructor(private readonly deps: SnapshotBrowserDeps) {}

  /** The restore point and the space's part of it; `not_found` when it doesn't hold the space. */
  part(snapshotId: string, spaceId: string): { snapshot: BackupSnapshotRef; space: SnapshotSpace } {
    const snapshot = this.deps.store.getSnapshot(snapshotId);
    if (!snapshot) throw new ApiError("not_found", "There is no such restore point.");
    const space = snapshot.spaces.find((s) => s.id === spaceId);
    if (!space) throw new ApiError("not_found", "That restore point doesn't hold this space.");
    return { snapshot, space };
  }

  async restic(snapshot: BackupSnapshotRef, opts: { userns?: boolean } = {}): Promise<ResticOps> {
    return this.deps.restic(await this.deps.store.repositoryEnv(snapshot.targetId), opts);
  }

  /** The direct children of a folder in a snapshot's tree, from the cache when it was listed before. */
  private async ls(snapshot: BackupSnapshotRef, dir: string): Promise<ResticNode[]> {
    const key = `${snapshot.id}\n${dir}`;
    let hit = this.cache.get(key);
    if (hit) {
      // Most recently used last, so the oldest goes first.
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    hit = this.restic(snapshot).then((r) => r.ls(snapshot.resticId, dir));
    this.cache.set(key, hit);
    hit.catch(() => this.cache.delete(key));
    const max = this.deps.cacheSize ?? 500;
    while (this.cache.size > max) this.cache.delete(this.cache.keys().next().value as string);
    return hit;
  }

  /** A folder's entries, as in `restic ls` but under the space's own paths. */
  async browse(
    snapshotId: string,
    spaceId: string,
    path: string,
  ): Promise<{ path: string; entries: BrowseEntry[] }> {
    const { snapshot, space } = this.part(snapshotId, spaceId);
    const at = locate(space, path);
    if (!at) {
      // The top: the areas this space has.
      const entries = (Object.keys(areasOf(space)) as Area[]).map((a) => ({
        name: a,
        type: "dir" as const,
        size: 0,
        mtime: snapshot.at,
        mode: "drwxr-xr-x",
      }));
      return { path: "/", entries: entries.sort((a, b) => a.name.localeCompare(b.name)) };
    }
    if (at.kind === "image") {
      const images = this.images();
      return {
        path: at.spacePath,
        entries: await images.list(await this.imageRef(snapshot, at.image), at.inner),
      };
    }
    const nodes = await this.ls(snapshot, at.snapshotPath);
    const children = nodes.filter((n) => posix.dirname(n.path) === at.snapshotPath);
    if (children.length === 0) {
      // An empty folder lists itself; a file or a missing path doesn't.
      const self = nodes.find((n) => n.path === at.snapshotPath);
      if (!self) throw new ApiError("not_found", `${at.spacePath} isn't in this restore point.`);
      if (self.type !== "dir")
        throw new ApiError("invalid_input", `${at.spacePath} is a file, not a folder.`);
    }
    return {
      path: at.spacePath,
      entries: children
        .flatMap((n) =>
          n.type === "other"
            ? []
            : [
                {
                  name: n.name,
                  type: n.type,
                  size: n.size,
                  mtime: n.mtime,
                  mode: modeString(n.type, goMode(n.mode)),
                },
              ],
        )
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  /** What a path is in the snapshot: its entry in its parent's listing. */
  async stat(
    snapshotId: string,
    spaceId: string,
    path: string,
  ): Promise<BrowseEntry & { spacePath: string }> {
    const { space } = this.part(snapshotId, spaceId);
    const at = locate(space, path);
    if (!at) throw new ApiError("invalid_input", "Say which file or folder, such as /space/notes.");
    const root = AREAS[at.area];
    if (at.spacePath === root)
      return { name: at.area, type: "dir", size: 0, mtime: "", mode: "drwxr-xr-x", spacePath: root };
    const parent = await this.browse(snapshotId, spaceId, posix.dirname(at.spacePath));
    const name = posix.basename(at.spacePath);
    const entry = parent.entries.find((e) => e.name === name);
    if (!entry) throw new ApiError("not_found", `${at.spacePath} isn't in this restore point.`);
    return { ...entry, spacePath: at.spacePath };
  }

  /** How a folder downloads: a zip, or a tar for a folder in a VM's disk image. */
  folderFormat(snapshotId: string, spaceId: string, path: string): "zip" | "tar" {
    const { space } = this.part(snapshotId, spaceId);
    return locate(space, path)?.kind === "image" ? "tar" : "zip";
  }

  /** A file's bytes, or a folder as a zip (a VM image's folder as a tar), streamed from the repository. */
  async open(snapshotId: string, spaceId: string, path: string): Promise<Opened> {
    const { snapshot, space } = this.part(snapshotId, spaceId);
    const entry = await this.stat(snapshotId, spaceId, path);
    const at = locate(space, entry.spacePath) as Located;
    const folder = entry.type === "dir";
    if (!folder && entry.type !== "file") {
      throw new ApiError(
        "invalid_input",
        `${entry.spacePath} is a link or a special file, which can't be downloaded.`,
      );
    }
    if (at.kind === "image") {
      const ref = await this.imageRef(snapshot, at.image);
      const body = await this.images().open(ref, at.inner, folder ? "tar" : "file");
      return folder
        ? { name: `${entry.name}.tar`, as: "tar", body }
        : { name: entry.name, as: "file", size: entry.size, body };
    }
    const restic = await this.restic(snapshot);
    if (folder) {
      // restic names a zip's entries by their path from the tree's root, so the folder's parent is made the root
      // (`<snapshot>:<subfolder>`): `project/a.txt`, not `spaces/<id>/disks/data/project/a.txt`. A folder whose name
      // in the snapshot isn't its own (`/space` is `folder/`) is the root itself, its entries at the zip's top.
      const base = posix.basename(at.snapshotPath);
      const [root, inRoot] =
        base === entry.name ? [posix.dirname(at.snapshotPath), `/${base}`] : [at.snapshotPath, "/"];
      return {
        name: `${entry.name}.zip`,
        as: "zip",
        body: restic.dump(`${snapshot.resticId}:${root}`, inRoot, { archive: "zip" }),
      };
    }
    return {
      name: entry.name,
      as: "file",
      size: entry.size,
      body: restic.dump(snapshot.resticId, at.snapshotPath),
    };
  }

  private images(): DiskImageReader {
    if (!this.deps.images) {
      throw new ApiError("unavailable", "This machine can't read a VM's disk image from a restore point.");
    }
    return this.deps.images;
  }

  private async imageRef(snapshot: BackupSnapshotRef, image: string): Promise<ImageRef> {
    return { snapshot, restic: await this.restic(snapshot), image };
  }
}
