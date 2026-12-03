import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/**
 * The one owner of the rule for what the server creates inside a space's folder: everything is writable by
 * everyone in the sandbox. The guest can't see host owners or groups, so group bits don't help; world bits
 * inside the sandbox reach only the space's members and TurnPanel's own service users, and the data folder
 * is 0700 on the host, so nothing is exposed there. Folders are 0777, files 0666, or 0777 when executable.
 * Uses chmod after creation (umask doesn't apply to it) and never changes the process umask.
 *
 * `.system/` is TurnPanel's protected folder and stays closed, so the rule skips it. The rule is for paths
 * inside a space folder only; callers don't apply it to app builds, databases, blobs or other host paths.
 */

const isSystemPath = (path: string): boolean => path.split(/[\\/]/).includes(".system");

/**
 * Linux names an open descriptor's folder as `/proc/self/fd/<n>`, so a tree can be walked through what was opened
 * rather than by names a sandbox user may swap for links in between.
 */
const anchored = process.platform === "linux" && existsSync("/proc/self/fd");

/**
 * The entry is opened without following a link (and without blocking on a pipe) and changed through that
 * descriptor, so a link a sandbox user swaps in after the server made the entry is refused, never followed to a
 * file outside the space.
 */
const OPEN = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Open one existing entry to the sandbox. Links are skipped, and so is anything under `.system`. */
export function shareInSpace(path: string): void {
  if (process.platform === "win32" || isSystemPath(path)) return;
  share(path, false);
}

/** Open an entry and, for a folder, everything under it (a copied or extracted tree). */
export function shareTree(path: string): void {
  if (process.platform === "win32" || isSystemPath(path)) return;
  share(path, true);
}

function share(path: string, tree: boolean): void {
  let fd: number;
  try {
    fd = openSync(path, OPEN);
  } catch {
    // A link (ELOOP), an entry gone, or one the server can't open: best effort, the entry is written either way.
    return;
  }
  try {
    const st = fstatSync(fd);
    const mode = st.isDirectory() ? 0o777 : st.mode & 0o111 ? 0o777 : 0o666;
    if ((st.mode & 0o777) !== mode) fchmodSync(fd, mode);
    if (!tree || !st.isDirectory()) return;
    // Elsewhere the folder is listed by name, after checking the name still holds the folder that was opened.
    const dir = anchored ? `/proc/self/fd/${fd}` : path;
    if (!anchored) {
      const now = lstatSync(path);
      if (now.ino !== st.ino || now.dev !== st.dev) return;
    }
    for (const name of readdirSync(dir)) if (name !== ".system") share(join(dir, name), true);
  } catch {
    // Best effort: the entry is written either way, and a sandbox user may only be unable to change it later.
  } finally {
    closeSync(fd);
  }
}

/**
 * Make a folder and any missing parents below `above`, each opened to the sandbox. Folders that already
 * exist are left as they are.
 */
export function mkdirShared(path: string, above: string): void {
  const missing: string[] = [];
  for (let p = path; ; p = dirname(p)) {
    const rel = relative(above, p);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || p === dirname(p)) break;
    try {
      lstatSync(p);
      break;
    } catch {
      missing.push(p);
    }
  }
  mkdirSync(path, { recursive: true });
  for (const p of missing) shareInSpace(p);
}
