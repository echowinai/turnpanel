import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Whether this system can name an entry under an opened folder: Linux's `/proc/self/fd/<n>/<name>` looks `name`
 * up in the folder the descriptor holds, wherever that folder's path now leads, as `openat` would.
 */
export const anchored = process.platform === "linux" && existsSync("/proc/self/fd");

/** O_NOFOLLOW where the system has it (not Windows, whose links need privileges to make). */
export const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** A folder held open, so calls on its entries reach that folder even if its path is changed after the check. */
export interface HeldDir {
  /** A path for any fs call that names `name` in the held folder, or the folder itself without a name. */
  path(name?: string): string;
  /** The path of an open descriptor, for a call that should use that very file. */
  fdPath(fd: number): string | undefined;
  close(): void;
}

/** Thrown when a folder on the way turned out not to be a plain folder, so the checked path no longer holds. */
export class ChangedPath extends Error {}

/**
 * Open the folder `real` (a real path, every link resolved, already checked to lie in `root`) one name at a time
 * from `root`, refusing a link at any step, and keep it open. `create` makes missing folders on the way, each
 * passed to `created` after it is made. A folder swapped for a link after the check makes this throw
 * `ChangedPath` instead of following it. On systems without `/proc/self/fd` each step is checked by its path,
 * which narrows the window between the check and the call without closing it.
 */
export function holdDir(
  root: string,
  real: string,
  options: { create?: boolean; created?: (path: string) => void } = {},
): HeldDir {
  const rel = relative(root, real);
  if (rel === ".." || rel.startsWith(`..${sep}`)) throw new ChangedPath();
  const names = rel.split(sep).filter(Boolean);
  if (!anchored) {
    let at = root;
    for (const name of names) {
      at = join(at, name);
      if (!existsSync(at) && options.create) {
        mkdirSync(at);
        options.created?.(at);
      }
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(at);
      } catch {
        throw new ChangedPath();
      }
      if (!st.isDirectory() || st.isSymbolicLink()) throw new ChangedPath();
    }
    return {
      path: (name) => (name === undefined ? at : join(at, name)),
      fdPath: () => undefined,
      close() {},
    };
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY;
  let fd = openSync(root, flags);
  try {
    for (const name of names) {
      const next = `/proc/self/fd/${fd}/${name}`;
      let child: number;
      try {
        child = openSync(next, flags | NOFOLLOW);
      } catch (error) {
        if (!options.create || (error as NodeJS.ErrnoException).code !== "ENOENT") throw new ChangedPath();
        try {
          mkdirSync(next);
        } catch (made) {
          if ((made as NodeJS.ErrnoException).code !== "EEXIST") throw made;
        }
        try {
          child = openSync(next, flags | NOFOLLOW);
        } catch {
          throw new ChangedPath();
        }
        options.created?.(next);
      }
      closeSync(fd);
      fd = child;
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const held = fd;
  return {
    path: (name) => (name === undefined ? `/proc/self/fd/${held}` : `/proc/self/fd/${held}/${name}`),
    fdPath: (other) => `/proc/self/fd/${other}`,
    close: () => closeSync(held),
  };
}

/**
 * Delete `name` in a held folder and, for a folder, everything under it. On Linux each folder on the way is opened
 * without following a link and emptied through its descriptor, so a sub-folder swapped for a link while the tree is
 * being deleted throws `ChangedPath` instead of deleting what the link leads to. Elsewhere the tree is removed by
 * name, as `rm` does.
 */
export function removeTree(dir: HeldDir, name: string): void {
  if (!anchored) {
    rmSync(dir.path(name), { recursive: true });
    return;
  }
  removeAt(dir.path(), name);
}

function removeAt(parent: string, name: string): void {
  const path = `${parent}/${name}`;
  if (!lstatSync(path).isDirectory()) {
    unlinkSync(path);
    return;
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | NOFOLLOW);
  } catch {
    throw new ChangedPath();
  }
  try {
    const held = `/proc/self/fd/${fd}`;
    for (const child of readdirSync(held)) removeAt(held, child);
  } finally {
    closeSync(fd);
  }
  rmdirSync(path);
}
