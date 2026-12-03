import {
  chmodSync,
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { join, posix } from "node:path";
import { ApiError } from "@turnpanel/api";
import { HARNESS_CATALOGUE, type HarnessCatalogueEntry } from "@turnpanel/api/harnesses";
import { padding, TAR_END, type TarEntry, TarParser, type TarSink, tarHeader } from "./tar.js";

/**
 * What a migration leaves out of the folders it copies (space-migration.md §1.3), and copying folders the server
 * reaches on the host. The guest agent's `fs.pack` applies the same rules inside a VM or container.
 */

export interface PackRules {
  /** Patterns relative to the folder, matched per segment; a leading `**` segment matches at any depth, a trailing slash only folders. */
  exclude: string[];
  leaveOutRebuildable: boolean;
}

export const PIECE = 512 * 1024;

/** Folders the "Leave out folders that can be rebuilt" switch leaves out, wherever they are. */
export const REBUILDABLE_FOLDERS = ["node_modules", ".next", ".turbo", "__pycache__"] as const;

/** A harness's credential files and session store, relative to a home (`~/` dropped) or absolute (`/space/...`). */
function harnessPaths(entry: HarnessCatalogueEntry): { credentials: string[]; sessions: string[] } {
  const credentials = [...entry.login.credentialPaths];
  if (entry.login.credential?.kind === "file") {
    credentials.push(entry.login.credential.path);
    const darwin = entry.login.credential.paths?.darwin;
    if (darwin) credentials.push(darwin);
  }
  return { credentials, sessions: [...(entry.sessionPaths ?? [])] };
}

const inHome = (p: string): string | undefined =>
  p.startsWith("~/") ? p.slice(2) : p.startsWith("/") ? undefined : p;

/** Always left out of a home, whatever the options: sign-ins, login homes, session stores, caches. */
export function homeExclusions(catalogue: readonly HarnessCatalogueEntry[] = HARNESS_CATALOGUE): string[] {
  const out = new Set<string>([".turnpanel-login/", ".cache/"]);
  for (const entry of catalogue) {
    const { credentials, sessions } = harnessPaths(entry);
    for (const c of credentials) {
      const rel = inHome(c);
      if (rel) out.add(rel);
    }
    for (const s of sessions) {
      const rel = inHome(s);
      if (rel) out.add(`${rel.replace(/\/+$/, "")}/`);
    }
  }
  return [...out];
}

/**
 * Always left out of `/space`: TurnPanel's own `.system/`, session stores kept there (pi's), and the automation
 * files, which the migration writes itself, turned off (§1.1, "Automations").
 */
export function spaceExclusions(catalogue: readonly HarnessCatalogueEntry[] = HARNESS_CATALOGUE): string[] {
  const out = new Set<string>([".system/", "automations/"]);
  for (const entry of catalogue) {
    for (const s of harnessPaths(entry).sessions) {
      if (s.startsWith("/space/")) out.add(`${s.slice("/space/".length).replace(/\/+$/, "")}/`);
    }
  }
  return [...out];
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end === -1) out += "\\[";
      else {
        out += `[${glob
          .slice(i + 1, end)
          .replace(/^!/, "^")
          .replace(/\\/g, "\\\\")}]`;
        i = end;
      }
    } else out += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/** Whether a path relative to the packed folder is excluded by one of the patterns. */
export function excludedBy(patterns: readonly string[]): (relative: string, isDir: boolean) => boolean {
  const compiled = patterns.map((raw) => {
    const dirOnly = raw.endsWith("/");
    const anyDepth = raw.startsWith("**/");
    const body = raw.replace(/^\*\*\//, "").replace(/\/+$/, "");
    return { dirOnly, anyDepth, re: globToRegExp(body) };
  });
  return (relative, isDir) => {
    for (const p of compiled) {
      if (p.dirOnly && !isDir) continue;
      if (p.re.test(relative)) return true;
      if (p.anyDepth) {
        for (let i = relative.indexOf("/"); i !== -1; i = relative.indexOf("/", i + 1)) {
          if (p.re.test(relative.slice(i + 1))) return true;
        }
      }
    }
    return false;
  };
}

/** Whether a folder on the host is one the rebuildable switch leaves out (§1.3). */
export function rebuildableFolder(path: string, name: string, parent: string): boolean {
  if ((REBUILDABLE_FOLDERS as readonly string[]).includes(name)) return true;
  if (existsSync(join(path, "pyvenv.cfg"))) return true;
  return name === "target" && existsSync(join(parent, "Cargo.toml"));
}

export interface Measure {
  files: number;
  bytes: number;
  /** Bytes under folders the rebuildable switch leaves out, counted whether or not it is on. */
  rebuildableBytes: number;
  links: number;
}

interface Walked {
  relative: string;
  full: string;
  type: "file" | "dir" | "symlink";
  size: number;
  mode: number;
  mtime: Date;
  rebuildable: boolean;
  /** A folder the rebuildable switch leaves out: measured, never packed. */
  skipped?: true;
}

/** Everything under `root` the rules keep, depth first, parents before children. Sockets, devices and pipes never. */
function* walk(root: string, rules: PackRules): Generator<Walked> {
  const excluded = excludedBy(rules.exclude);
  function* visit(dir: string, rel: string, inRebuildable: boolean): Generator<Walked> {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const full = join(dir, e.name);
      const relative = rel ? `${rel}/${e.name}` : e.name;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      const isDir = st.isDirectory();
      if (!isDir && !st.isFile() && !st.isSymbolicLink()) continue;
      if (excluded(relative, isDir)) continue;
      const base = { relative, full, size: 0, mode: st.mode & 0o7777, mtime: st.mtime };
      if (isDir) {
        const rebuildable = inRebuildable || rebuildableFolder(full, e.name, dir);
        if (rebuildable && rules.leaveOutRebuildable) {
          // Still measured, for what the switch saves.
          yield { ...base, type: "dir", rebuildable, skipped: true };
          continue;
        }
        yield { ...base, type: "dir", rebuildable };
        yield* visit(full, relative, rebuildable);
      } else if (st.isSymbolicLink()) {
        yield { ...base, type: "symlink", rebuildable: inRebuildable };
      } else {
        yield { ...base, type: "file", size: st.size, rebuildable: inRebuildable };
      }
    }
  }
  yield* visit(root, "", false);
}

function folderBytes(dir: string): number {
  let total = 0;
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    try {
      const st = lstatSync(full);
      if (st.isDirectory()) total += folderBytes(full);
      else if (st.isFile()) total += st.size;
    } catch {
      // vanished while measuring
    }
  }
  return total;
}

/** Counts what packing `root` with these rules would copy (a missing folder holds nothing). */
export function measureHost(root: string, rules: PackRules): Measure {
  const m: Measure = { files: 0, bytes: 0, rebuildableBytes: 0, links: 0 };
  if (!existsSync(root)) return m;
  for (const w of walk(root, rules)) {
    if (w.skipped) {
      m.rebuildableBytes += folderBytes(w.full);
      continue;
    }
    if (w.type === "file") {
      m.files += 1;
      m.bytes += w.size;
      if (w.rebuildable) m.rebuildableBytes += w.size;
    } else if (w.type === "symlink") m.links += 1;
  }
  return m;
}

/**
 * A tar of `root` as `fs.pack` makes one, in pieces of at most 512 KiB. `owner` names the Linux user a path
 * belongs to ("" for the space): on the host every file is the service account's, so ownership comes from where
 * the file is (a person's home).
 */
export async function* packHost(
  root: string,
  rules: PackRules,
  owner: (relative: string) => string = () => "",
): AsyncGenerator<Uint8Array> {
  if (!existsSync(root)) {
    yield TAR_END;
    return;
  }
  let out: Buffer[] = [];
  let size = 0;
  const add = (b: Buffer) => {
    out.push(b);
    size += b.length;
  };
  const flush = function* (all: boolean): Generator<Uint8Array> {
    if (size === 0) return;
    let joined = Buffer.concat(out);
    while (joined.length >= PIECE || (all && joined.length > 0)) {
      yield joined.subarray(0, PIECE);
      joined = joined.subarray(Math.min(PIECE, joined.length));
    }
    out = joined.length ? [joined] : [];
    size = joined.length;
  };
  for (const w of walk(root, rules)) {
    if (w.skipped) continue;
    let linkTarget = "";
    if (w.type === "symlink") {
      try {
        linkTarget = readlinkSync(w.full);
      } catch {
        continue;
      }
    }
    const entry: TarEntry = {
      path: w.relative,
      type: w.type,
      size: w.size,
      mode: w.mode,
      mtime: w.mtime,
      linkTarget,
      uname: owner(w.relative),
    };
    if (w.type !== "file") {
      add(tarHeader(entry));
      yield* flush(false);
      continue;
    }
    let fd: number;
    try {
      fd = openSync(w.full, "r");
    } catch {
      continue;
    }
    try {
      add(tarHeader(entry));
      // A file that grows while it is read is cut at the size its header says; one that shrinks is padded.
      let left = w.size;
      const buf = Buffer.alloc(Math.min(PIECE, Math.max(left, 1)));
      while (left > 0) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, left), null);
        if (n === 0) {
          add(Buffer.alloc(left));
          left = 0;
          break;
        }
        add(Buffer.from(buf.subarray(0, n)));
        left -= n;
        yield* flush(false);
      }
      add(padding(w.size));
      yield* flush(false);
    } finally {
      closeSync(fd);
    }
  }
  add(TAR_END);
  yield* flush(true);
}

/** Where `relative` would land under `root`, refusing absolute paths and `..`. */
export function safeRelative(relative: string): string {
  const clean = posix.normalize(relative);
  if (
    !relative ||
    posix.isAbsolute(relative) ||
    clean === ".." ||
    clean.startsWith("../") ||
    relative.includes("\0")
  )
    throw new ApiError(
      "invalid_input",
      `The copy holds an unsafe path (${JSON.stringify(relative)}) and was refused.`,
    );
  return clean === "." ? "" : clean;
}

/** Refuses a path whose existing parts below `root` include a symbolic link, so nothing is written through one. */
function checkNoLinks(root: string, relative: string): void {
  const parts = relative.split("/");
  let at = root;
  for (let i = 0; i < parts.length - 1; i++) {
    at = join(at, parts[i] as string);
    try {
      if (lstatSync(at).isSymbolicLink())
        throw new ApiError(
          "invalid_input",
          `The copy would write through a link at ${relative} and was refused.`,
        );
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return;
    }
  }
}

export interface UnpackCounts {
  files: number;
  dirs: number;
  links: number;
}

/**
 * Writes a tar into `root` on the host, as `fs.unpack` does in a guest: modes and times from the archive, links
 * made as they are, never written through. Ownership is the service account's, as everything on the host is.
 */
export async function unpackHost(root: string, pieces: AsyncIterable<Uint8Array>): Promise<UnpackCounts> {
  mkdirSync(root, { recursive: true });
  const counts: UnpackCounts = { files: 0, dirs: 0, links: 0 };
  const dirs: { path: string; mode: number; mtime: Date }[] = [];
  let fd: number | undefined;
  let current: { path: string; mode: number; mtime: Date } | undefined;
  const sink: TarSink = {
    entry(e) {
      const rel = safeRelative(e.path);
      if (!rel) return;
      checkNoLinks(root, rel);
      const target = join(root, rel);
      if (e.type === "dir") {
        try {
          if (!lstatSync(target).isDirectory()) rmSync(target, { force: true });
        } catch {
          // not there yet
        }
        mkdirSync(target, { recursive: true });
        dirs.push({ path: target, mode: e.mode, mtime: e.mtime });
        counts.dirs += 1;
        return;
      }
      if (e.type === "other") return;
      mkdirSync(join(target, ".."), { recursive: true });
      try {
        const st = lstatSync(target);
        rmSync(target, { recursive: st.isDirectory(), force: true });
      } catch {
        // not there yet
      }
      if (e.type === "symlink") {
        symlinkSync(e.linkTarget, target);
        counts.links += 1;
        return;
      }
      fd = openSync(target, "wx", 0o600);
      current = { path: target, mode: e.mode, mtime: e.mtime };
      counts.files += 1;
    },
    data(bytes) {
      if (fd !== undefined) writeSync(fd, bytes);
    },
    endEntry() {
      if (fd !== undefined) {
        closeSync(fd);
        fd = undefined;
      }
      if (current) {
        chmodSync(current.path, current.mode & 0o7777);
        utimesSync(current.path, current.mtime, current.mtime);
        current = undefined;
      }
    },
  };
  const parser = new TarParser(sink);
  try {
    for await (const piece of pieces) parser.push(piece);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  // Folders last, deepest first, so writing into them didn't need their final mode.
  for (const d of dirs.reverse()) {
    try {
      chmodSync(d.path, (d.mode & 0o7777) | 0o700);
      utimesSync(d.path, d.mtime, d.mtime);
    } catch {
      // a folder a later entry replaced
    }
  }
  return counts;
}

/** What the server notices in a tar passing through it: linked git worktrees, and links that point outside. */
export interface Observed {
  /** `<repo>/.git/worktrees/<name>/gitdir` contents by repository folder (relative), with the repo's owner. */
  worktrees: { repo: string; owner: string; gitdir: string }[];
  /** Symbolic links with absolute targets: their path (relative) and target. */
  absoluteLinks: { path: string; target: string }[];
}

/** Passes a tar through unchanged while noting what `Observed` describes. */
export async function* observe(
  pieces: AsyncIterable<Uint8Array>,
  into: Observed,
): AsyncGenerator<Uint8Array> {
  const owners = new Map<string, string>();
  let capturing: { repo: string; parts: Buffer[] } | undefined;
  const parser = new TarParser({
    entry(e) {
      if (e.type === "dir" && e.path.endsWith("/.git")) owners.set(e.path.slice(0, -5), e.uname);
      if (e.type === "dir" && e.path === ".git") owners.set("", e.uname);
      // A Windows host reads a link's target with its own separator, and may root it with a drive letter.
      if (e.type === "symlink" && /^([\\/]|[A-Za-z]:)/.test(e.linkTarget))
        into.absoluteLinks.push({ path: e.path, target: e.linkTarget });
      const m = /^(?:(.*)\/)?\.git\/worktrees\/[^/]+\/gitdir$/.exec(e.path);
      capturing = m && e.type === "file" && e.size < 8192 ? { repo: m[1] ?? "", parts: [] } : undefined;
    },
    data(bytes) {
      capturing?.parts.push(Buffer.from(bytes));
    },
    endEntry() {
      if (capturing) {
        into.worktrees.push({
          repo: capturing.repo,
          owner: owners.get(capturing.repo) ?? "",
          gitdir: Buffer.concat(capturing.parts).toString("utf8").trim(),
        });
        capturing = undefined;
      }
    },
  });
  for await (const piece of pieces) {
    parser.push(piece);
    yield piece;
  }
}
