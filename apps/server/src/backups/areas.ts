import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { Readable } from "node:stream";
import { ApiError } from "@turnpanel/api";
import { packHost } from "../spaces/migration/folders.js";
import type { Area, DiskImageReader, Located } from "./browse.js";
import type { AreaFiles, FillSource } from "./restore.js";

/**
 * The three ways a restore reaches a space's files (backups.md section 7.2): the host for `/space` and a host space's
 * `/work`; the sandbox helper's user namespace for a container's data folder, whose files belong to subordinate
 * uids; the guest agent for a VM's data disk.
 */

const AREA_ROOT: Record<Area, string> = { space: "/space", data: "/data", work: "/work" };

function tree(item: Located): Extract<Located, { kind: "tree" }> {
  if (item.kind !== "tree") throw new ApiError("internal", "A disk image can't be restored on the host.");
  return item;
}

/** On the host: `root` is where the area is (`<space>/folder` for /space, the work folder of Computer or a local space). */
export class HostArea implements AreaFiles {
  constructor(
    private readonly root: string,
    private readonly area: Area,
  ) {}

  target(spacePath: string): string {
    return join(this.root, spacePath.slice(AREA_ROOT[this.area].length));
  }

  async tempDir(restoreId: string): Promise<string> {
    // In /space, TurnPanel's own folder, which listings leave out; elsewhere a hidden folder beside the files.
    const dir =
      this.area === "space"
        ? join(this.root, ".system", `restore-${restoreId}`)
        : join(this.root, `.turnpanel-restore-${restoreId}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async fill(temp: string, item: Located, from: FillSource): Promise<string> {
    const t = tree(item);
    const restic = await from.restic();
    await restic.restore(from.snapshot.resticId, { target: temp, include: [t.snapshotPath] });
    const at = join(temp, t.snapshotPath);
    if (!existsSync(at)) throw new ApiError("not_found", `${item.spacePath} isn't in this restore point.`);
    return at;
  }

  async exists(path: string): Promise<boolean> {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  }

  async move(from: string, to: string): Promise<void> {
    // The folder it was in may be gone since; it comes back.
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
  }

  async remove(path: string): Promise<void> {
    rmSync(path, { recursive: true, force: true });
  }
}

/** Root's file operations inside the service account's user namespace (`turnpanel-sandbox userns -- ...`). */
export interface NamespaceFiles {
  exists(path: string): Promise<boolean>;
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** `turnpanel-sandbox userns -- <argv>`, the helper's command for running a program as namespace root (backups.md section 2). */
export class SandboxNamespaceFiles implements NamespaceFiles {
  constructor(
    private readonly helper: string,
    private readonly env: Record<string, string> = {},
  ) {}

  private run(argv: string[]): Promise<{ code: number; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        this.helper,
        ["userns", "--", ...argv],
        { env: this.env, timeout: 10 * 60_000 },
        (err, _out, stderr) =>
          resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stderr: String(stderr) }),
      );
    });
  }

  async exists(path: string): Promise<boolean> {
    return (await this.run(["test", "-e", path, "-o", "-L", path])).code === 0;
  }

  async move(from: string, to: string): Promise<void> {
    await this.run(["mkdir", "-p", "--", posix.dirname(to)]);
    const r = await this.run(["mv", "-T", "--", from, to]);
    if (r.code !== 0)
      throw new ApiError(
        "unavailable",
        `Moving the restored file into place didn't work: ${r.stderr.trim()}`,
      );
  }

  async remove(path: string): Promise<void> {
    await new Promise<void>((resolve, reject) =>
      execFile(this.helper, ["remove", path], { env: this.env }, (err) => (err ? reject(err) : resolve())),
    );
  }
}

/** A container's `/data` and `/work`: its data folder on the host, `<space>/disks/data`, through the namespace. */
export class ContainerArea implements AreaFiles {
  constructor(
    private readonly dataFolder: string,
    private readonly area: Area,
    private readonly ns: NamespaceFiles,
  ) {}

  private root(): string {
    return this.area === "work" ? join(this.dataFolder, "work") : this.dataFolder;
  }

  target(spacePath: string): string {
    return join(this.root(), spacePath.slice(AREA_ROOT[this.area].length));
  }

  async tempDir(restoreId: string): Promise<string> {
    // Made by restic inside the namespace, so namespace root owns it.
    return join(this.root(), `.turnpanel-restore-${restoreId}`);
  }

  async fill(temp: string, item: Located, from: FillSource): Promise<string> {
    const t = tree(item);
    const restic = await from.restic({ userns: true });
    await restic.restore(from.snapshot.resticId, { target: temp, include: [t.snapshotPath] });
    const at = join(temp, t.snapshotPath);
    if (!(await this.ns.exists(at)))
      throw new ApiError("not_found", `${item.spacePath} isn't in this restore point.`);
    return at;
  }

  exists(path: string): Promise<boolean> {
    return this.ns.exists(path);
  }

  move(from: string, to: string): Promise<void> {
    return this.ns.move(from, to);
  }

  remove(path: string): Promise<void> {
    return this.ns.remove(path);
  }
}

/** File operations in a running VM, through its guest agent (guest-agent.md section 3). */
export interface GuestRootFiles {
  exists(path: string): Promise<boolean>;
  /** A tar into `root`, as root, each file given to the user its owner names (`fs.unpack`). */
  unpack(root: string, pieces: AsyncIterable<Uint8Array>): Promise<void>;
  move(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** A VM's `/data` and `/work`, on its data disk: the restore point's disk image read on the host, unpacked in the VM. */
export class GuestArea implements AreaFiles {
  constructor(
    private readonly area: Area,
    private readonly guest: GuestRootFiles,
    private readonly images: DiskImageReader | undefined,
    private readonly scratch: string = tmpdir(),
  ) {}

  target(spacePath: string): string {
    return spacePath;
  }

  async tempDir(restoreId: string): Promise<string> {
    // In the area itself: /work is a bind mount in the VM, and a rename can't cross from /data into it.
    return posix.join(AREA_ROOT[this.area], `.turnpanel-restore-${restoreId}`);
  }

  async fill(temp: string, item: Located, from: FillSource): Promise<string> {
    const name = posix.basename(item.spacePath);
    let tar: AsyncIterable<Uint8Array>;
    let done = () => {};
    if (item.kind === "image") {
      if (!this.images)
        throw new ApiError("unavailable", "This machine can't read a VM's disk image from a restore point.");
      const body = await this.images.open(
        { snapshot: from.snapshot, restic: await from.restic(), image: item.image },
        item.inner,
        "tar",
      );
      tar = body as AsyncIterable<Uint8Array>;
    } else {
      // A tree: restored on the host, then packed as fs.pack packs a folder.
      const dir = mkdtempSync(join(this.scratch, "tp-restore-"));
      done = () => rmSync(dir, { recursive: true, force: true });
      const restic = await from.restic();
      await restic.restore(from.snapshot.resticId, { target: dir, include: [item.snapshotPath] });
      tar = Readable.from(
        packHost(join(dir, posix.dirname(item.snapshotPath)), { exclude: [], leaveOutRebuildable: false }),
      );
    }
    try {
      await this.guest.unpack(temp, tar);
    } finally {
      done();
    }
    const at = posix.join(temp, name);
    if (!(await this.guest.exists(at)))
      throw new ApiError("not_found", `${item.spacePath} isn't in this restore point.`);
    return at;
  }

  exists(path: string): Promise<boolean> {
    return this.guest.exists(path);
  }

  move(from: string, to: string): Promise<void> {
    return this.guest.move(from, to);
  }

  remove(path: string): Promise<void> {
    return this.guest.remove(path);
  }
}

/**
 * The guest agent client's calls, all as root (guest-agent.md section 3): `fs.unpack` gives each file to the user its
 * owner names, and `fs.exists`, `fs.move` and `fs.remove` reach every member's files and `/data` itself.
 */
export function guestRootFiles(client: {
  rootFs: {
    exists(path: string): Promise<boolean>;
    move(from: string, to: string): Promise<void>;
    remove(path: string): Promise<void>;
  };
  pack: { write(root: string, pieces: AsyncIterable<Uint8Array>): Promise<unknown> };
}): GuestRootFiles {
  return {
    exists: (path) => client.rootFs.exists(path),
    unpack: async (root, pieces) => {
      await client.pack.write(root, pieces);
    },
    move: (from, to) => client.rootFs.move(from, to),
    remove: (path) => client.rootFs.remove(path),
  };
}

export interface AreaChoice {
  /** A space's folder on the host (`/space`). */
  folder(spaceId: string): string;
  /** Computer's or a local space's work folder on the host (`/work`). */
  workdir(spaceId: string): string;
  /** A container space's data folder, `<data>/spaces/<id>/disks/data`. */
  containerData(spaceId: string): string;
  ns: NamespaceFiles;
  /** The running VM's guest agent (`guestRootFiles`); undefined while it isn't running. */
  guest(spaceId: string, personId: string): GuestRootFiles | undefined;
  images: DiskImageReader | undefined;
}

/** Which of the three ways reaches an area of a space (the `area` of `RestoreServiceDeps`). */
export function chooseArea(o: AreaChoice) {
  return (space: { id: string; kind: string; sandbox?: string }, area: Area, personId: string): AreaFiles => {
    if (area === "space") return new HostArea(o.folder(space.id), "space");
    if (space.kind !== "regular") {
      if (area === "data") throw new ApiError("not_found", "This space has no /data to restore into.");
      return new HostArea(o.workdir(space.id), "work");
    }
    if (space.sandbox === "container") return new ContainerArea(o.containerData(space.id), area, o.ns);
    const guest = o.guest(space.id, personId);
    if (!guest)
      throw new ApiError(
        "space_offline",
        "The space's VM isn't running, so its /data can't be restored. Start it and try again.",
      );
    return new GuestArea(area, guest, o.images);
  };
}
