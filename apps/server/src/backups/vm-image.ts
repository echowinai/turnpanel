import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { ApiError } from "@turnpanel/api";
import { packHost } from "../spaces/migration/folders.js";
import {
  type BrowseEntry,
  type DiskImageReader,
  type EntryType,
  type ImageRef,
  modeString,
} from "./browse.js";

/**
 * A VM's `/data` in a restore point is its disk image (backups.md section 4). To browse it, the image is restored once
 * per restore point into `<data>/run/backups/images/` and read with `debugfs` (the same tool that unpacks base images
 * for containers, space-runtime.md section 9.2), never mounted.
 */
export interface DebugfsImageReaderOptions {
  cacheDir: string;
  debugfs?: string;
  /** Restored images kept at once; older ones are removed. */
  keep?: number;
  /** Runs debugfs with `-R <request> <image>` and answers its standard output. */
  run?: (debugfs: string, args: string[]) => Promise<string>;
}

const defaultRun = (debugfs: string, args: string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(debugfs, args, { maxBuffer: 64 * 1024 * 1024 }, (err, out, stderr) =>
      err
        ? reject(
            new ApiError(
              "unavailable",
              `Reading the VM's disk image didn't work: ${stderr.trim() || err.message}`,
            ),
          )
        : resolve(out),
    );
  });

/** debugfs takes its request as one line; a path is quoted, so it may hold spaces but not quotes or newlines. */
function quoted(path: string): string {
  if (/["\n\r\\]/.test(path))
    throw new ApiError("invalid_input", "That path has characters a disk image can't be read with.");
  return `"${path}"`;
}

function typeOf(mode: number): EntryType | undefined {
  switch (mode & 0o170000) {
    case 0o040000:
      return "dir";
    case 0o100000:
      return "file";
    case 0o120000:
      return "symlink";
    default:
      return undefined;
  }
}

/** Parses `debugfs -R "ls -p <dir>"`: `/<inode>/<mode>/<uid>/<gid>/<name>/<size>/` per entry, size empty for folders. */
export function parseLsP(out: string): BrowseEntry[] {
  const entries: BrowseEntry[] = [];
  for (const line of out.split("\n")) {
    const m = /^\/(\d+)\/(\d+)\/(\d+)\/(\d+)\/(.*)\/(\d*)\/$/.exec(line.trim());
    if (!m) continue;
    const name = m[5] as string;
    if (name === "." || name === ".." || name === "lost+found") continue;
    const mode = Number.parseInt(m[2] as string, 8);
    const type = typeOf(mode);
    if (!type) continue; // sockets, devices, pipes
    entries.push({ name, type, size: Number(m[6] || 0), mtime: "", mode: modeString(type, mode & 0o7777) });
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

export class DebugfsImageReader implements DiskImageReader {
  private readonly restored = new Map<string, Promise<string>>();

  constructor(private readonly opts: DebugfsImageReaderOptions) {}

  private get debugfs(): string {
    return this.opts.debugfs ?? "debugfs";
  }

  private run(args: string[]): Promise<string> {
    return (this.opts.run ?? defaultRun)(this.debugfs, args);
  }

  /** The image restored on this machine, once per restore point and image. */
  image(ref: ImageRef): Promise<string> {
    const key = `${ref.snapshot.id}\n${ref.image}`;
    let hit = this.restored.get(key);
    if (!hit) {
      const dir = join(this.opts.cacheDir, ref.snapshot.id);
      hit = (async () => {
        const file = join(dir, ref.image);
        if (!existsSync(file)) {
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          await ref.restic.restore(ref.snapshot.resticId, { target: dir, include: [ref.image] });
        }
        return file;
      })();
      this.restored.set(key, hit);
      hit.catch(() => this.restored.delete(key));
      const keep = this.opts.keep ?? 2;
      while (this.restored.size > keep) {
        const oldest = this.restored.keys().next().value as string;
        this.restored.delete(oldest);
        rmSync(join(this.opts.cacheDir, oldest.split("\n")[0] as string), { recursive: true, force: true });
      }
    }
    return hit;
  }

  async list(ref: ImageRef, inner: string): Promise<BrowseEntry[]> {
    const file = await this.image(ref);
    const out = await this.run(["-R", `ls -p ${quoted(inner)}`, file]);
    if (!out.trim() && inner !== "/")
      throw new ApiError("not_found", "That folder isn't in this restore point.");
    return parseLsP(out);
  }

  async open(ref: ImageRef, inner: string, as: "file" | "tar"): Promise<Readable> {
    const file = await this.image(ref);
    if (as === "file") {
      const child = spawn(this.debugfs, ["-R", `cat ${quoted(inner)}`, file], {
        stdio: ["ignore", "pipe", "ignore"],
      });
      return child.stdout;
    }
    // A folder: dumped into a private temporary folder, then packed as fs.pack packs one.
    const tmp = mkdtempSync(join(this.opts.cacheDir, ".dump-"));
    await this.run(["-R", `rdump ${quoted(inner)} ${quoted(tmp)}`, file]);
    const out = new PassThrough();
    Readable.from(packHost(tmp, { exclude: [], leaveOutRebuildable: false }))
      .on("error", (e) => out.destroy(e))
      .pipe(out)
      .on("close", () => rmSync(tmp, { recursive: true, force: true }));
    return out;
  }
}
