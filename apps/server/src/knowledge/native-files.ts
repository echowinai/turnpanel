import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, parse, posix } from "node:path";
import { ApiError } from "@turnpanel/api";
import { holdDir, NOFOLLOW, removeTree } from "../files/beneath.js";
import type { GuestAgentClient } from "../runtime/types.js";

/** One entry of a harness's folder. Links are reported as neither, so they are never followed. */
export interface NativeEntry {
  name: string;
  dir: boolean;
  file: boolean;
  size: number;
  modifiedAt: string;
}

/**
 * Access to a person's harness folders in a VM or on the host. Discovery uses only reads. The Skills page
 * can explicitly change a discovered writable source. An unreadable file is absent during discovery.
 */
export interface NativeFiles {
  join(...parts: string[]): string;
  canonicalRoot?(path: string): string;
  isFolder?(path: string): Promise<boolean>;
  list(path: string): Promise<NativeEntry[] | undefined>;
  read(path: string, maxBytes: number): Promise<Uint8Array | undefined>;
  edit?(
    root: string,
    path: string,
    before: string | null,
    after: string | Uint8Array | null,
    expectedEncoding?: "utf8" | "base64",
  ): Promise<void>;
  mkdir?(root: string, path: string): Promise<void>;
  move?(root: string, from: string, to: string): Promise<void>;
  remove?(root: string): Promise<void>;
}

/** The host's own folders, for Computer and local spaces. Links are skipped: they could lead into TurnPanel's data. */
export function hostNativeFiles(): NativeFiles {
  return {
    join: (...parts) => join(...parts),
    canonicalRoot(path) {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    },
    async isFolder(path) {
      try {
        return lstatSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    async mkdir(root, path) {
      const next = join(root, path);
      const dir = holdDir(parse(root).root, dirname(next));
      try {
        mkdirSync(dir.path(basename(next)));
      } finally {
        dir.close();
      }
    },
    async move(root, from, to) {
      const fromPath = join(root, from);
      const toPath = join(root, to);
      const source = holdDir(parse(root).root, dirname(fromPath));
      try {
        const target = holdDir(parse(root).root, dirname(toPath));
        try {
          const a = source.path(basename(fromPath));
          const b = target.path(basename(toPath));
          const status = lstatSync(a);
          if (!status.isDirectory() && !status.isFile()) throw changed(from);
          try {
            lstatSync(b);
            throw new ApiError("conflict", `${to} already exists.`);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          renameSync(a, b);
        } finally {
          target.close();
        }
      } finally {
        source.close();
      }
    },
    async remove(root) {
      const parent = holdDir(parse(root).root, dirname(root));
      try {
        const leaf = basename(root);
        if (!lstatSync(parent.path(leaf)).isDirectory()) throw changed(leaf);
        removeTree(parent, leaf);
      } finally {
        parent.close();
      }
    },
    async edit(root, path, before, after, expectedEncoding = "utf8") {
      const destination = join(root, path);
      const dir = holdDir(parse(root).root, dirname(destination));
      const file = dir.path(basename(destination));
      const staged = dir.path(`.skill-edit-${randomUUID()}`);
      try {
        let current: string | null = null;
        let mode: number | undefined;
        let fd: number | undefined;
        try {
          fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.size > 256 * 1024) throw changed(path);
          mode = stat.mode & 0o777;
          current = readFileSync(fd, expectedEncoding);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
        if (current !== before) throw changed(path);
        if (after === null) rmSync(file);
        else {
          writeFileSync(staged, after, { flag: "wx", mode });
          if (before === null) linkSync(staged, file);
          else renameSync(staged, file);
        }
      } finally {
        rmSync(staged, { force: true });
        dir.close();
      }
    },
    async list(path) {
      try {
        return readdirSync(path).flatMap((name) => {
          try {
            const st = lstatSync(join(path, name));
            return [
              {
                name,
                dir: st.isDirectory(),
                file: st.isFile(),
                size: st.size,
                modifiedAt: st.mtime.toISOString(),
              },
            ];
          } catch {
            return [];
          }
        });
      } catch {
        return undefined;
      }
    },
    async read(path, maxBytes) {
      try {
        const st = lstatSync(path);
        if (!st.isFile() || st.size > maxBytes) return undefined;
        return readFileSync(path);
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * A space VM's folders, read through the guest agent as the person's Linux user, so their own permissions apply.
 * `as` makes the user first (`GuestUsers`), so a VM that restarted doesn't read as a person whose harness folders
 * are all gone.
 */
export function guestNativeFiles(
  guest: GuestAgentClient,
  user: string,
  as: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn(),
): NativeFiles {
  const checkFolder = async (path: string) => {
    let parent = "";
    for (const segment of path.split("/").filter(Boolean)) {
      parent += `/${segment}`;
      const st = await as(() => guest.fs.stat(user, parent, false));
      if (!st.isDir || st.isSymlink) throw changed(path);
    }
  };
  const statIfPresent = async (path: string) => {
    try {
      return await as(() => guest.fs.stat(user, path, false));
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "not_found") throw error;
      return undefined;
    }
  };
  return {
    join: (...parts) => posix.join(...parts),
    async isFolder(path) {
      try {
        const entry = await as(() => guest.fs.stat(user, path, false));
        return entry.isDir && !entry.isSymlink;
      } catch {
        return false;
      }
    },
    async mkdir(root, path) {
      const next = posix.join(root, path);
      await checkFolder(posix.dirname(next));
      await as(() => guest.fs.mkdir(user, next));
    },
    async move(root, from, to) {
      const source = posix.join(root, from);
      const target = posix.join(root, to);
      await checkFolder(posix.dirname(source));
      await checkFolder(posix.dirname(target));
      const info = await as(() => guest.fs.stat(user, source, false));
      if (info.isSymlink) throw changed(from);
      if (await statIfPresent(target)) throw new ApiError("conflict", `${to} already exists.`);
      await as(() => guest.fs.rename(user, source, target));
    },
    async remove(root) {
      await checkFolder(root);
      await as(() => guest.fs.delete(user, root, { recursive: true }));
    },
    async edit(root, path, before, after, expectedEncoding = "utf8") {
      await checkFolder(posix.join(root, posix.dirname(path)));
      const file = posix.join(root, path);
      const stat = await statIfPresent(file);
      if (stat?.isDir || stat?.isSymlink || (stat && stat.size > 256 * 1024)) throw changed(path);
      const current = stat
        ? Buffer.from(await as(() => guest.fs.readFile(user, file, { maxBytes: 256 * 1024 }))).toString(
            expectedEncoding,
          )
        : null;
      if (current !== before) throw changed(path);
      if (after === null) await as(() => guest.fs.delete(user, file));
      else if (!stat) await as(() => guest.fs.write(user, file, Buffer.from(after), { exclusive: true }));
      else {
        const staged = posix.join(posix.dirname(file), `.skill-edit-${randomUUID()}`);
        await as(() =>
          guest.fs.write(user, staged, Buffer.from(after), { exclusive: true, mode: stat.mode }),
        );
        try {
          const checked = await statIfPresent(file);
          if (
            !checked ||
            checked.isSymlink ||
            checked.modifiedAt !== stat.modifiedAt ||
            checked.size !== stat.size
          )
            throw changed(path);
          await as(() => guest.fs.rename(user, staged, file));
        } finally {
          await as(() => guest.fs.delete(user, staged)).catch(() => {});
        }
      }
    },
    async list(path) {
      try {
        const entries = await as(() => guest.fs.list(user, path));
        return entries.map((e) => ({
          name: e.name,
          dir: e.isDir && !e.isSymlink,
          file: !e.isDir && !e.isSymlink,
          size: e.size,
          modifiedAt: e.modifiedAt,
        }));
      } catch {
        return undefined;
      }
    },
    async read(path, maxBytes) {
      try {
        const st = await as(() => guest.fs.stat(user, path));
        if (st.isDir || st.isSymlink || st.size > maxBytes) return undefined;
        return await as(() => guest.fs.readFile(user, path, { maxBytes }));
      } catch {
        return undefined;
      }
    },
  };
}

function changed(path: string): ApiError {
  return new ApiError("conflict", `${path} changed on disk. Reload it before saving.`);
}
