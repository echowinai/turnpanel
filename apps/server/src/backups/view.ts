import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Bind } from "./restic.js";

/**
 * The folder restic backs up (backups.md section 6, step 4): the restore point's layout (`layout.ts`) laid out
 * under one stable path, `<data>/backup-staging/<targetId>/view`, so restic stores `/org/...` and `/spaces/<id>/...`
 * at the snapshot's root and finds the previous restore point as its parent.
 *
 * - With the user-namespace helper (Linux), the view holds only mount points: `turnpanel-sandbox userns` binds every
 *   folder and file into place inside restic's own mount namespace, so nothing is copied and every member's files
 *   are read as they are.
 * - Without it (a per-user install, macOS, Windows), the view is made of hard links to the live files (copies where
 *   a link can't be made: another disk, or a file this account can't link), with folders made to match. restic is
 *   then told to ignore the ctime and inode a link changes.
 */

export interface ViewItem {
  source: string;
  /** Relative to the view's root. */
  as: string;
  kind: "dir" | "file";
}

export interface View {
  root: string;
  mode: "binds" | "links";
  binds: Bind[];
  /** restic `--exclude` patterns (absolute paths in the view), for binds mode. */
  excludes: string[];
  /** What to back up, relative to the root. */
  paths: string[];
  linked: number;
  copied: number;
  /** Files that couldn't be linked or copied, as view-relative paths. */
  unreadable: string[];
}

/** restic patterns are globs: a path is matched literally once these are escaped. */
export function escapeGlob(path: string): string {
  return path.replace(/[\\*?[\]]/g, (c) => `\\${c}`);
}

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

export function buildView(o: {
  root: string;
  items: ViewItem[];
  /** Host paths left out. */
  exclude: string[];
  useBinds: boolean;
  manifest: string;
}): View {
  rmSync(o.root, { recursive: true, force: true });
  mkdirSync(o.root, { recursive: true, mode: 0o700 });
  writeFileSync(join(o.root, "manifest.json"), o.manifest, { mode: 0o600 });
  // Parents before what is placed inside them (the audit folder, then its index's copy).
  const items = [...o.items].sort((a, b) => a.as.split("/").length - b.as.split("/").length);
  const tops = new Set<string>(["manifest.json"]);
  for (const i of items) tops.add(i.as.split("/")[0] as string);
  const view: View = {
    root: o.root,
    mode: o.useBinds ? "binds" : "links",
    binds: [],
    excludes: [],
    paths: [...tops].sort(),
    linked: 0,
    copied: 0,
    unreadable: [],
  };
  const targets = new Set(items.map((i) => join(o.root, i.as)));
  if (o.useBinds) {
    for (const i of items) {
      const target = join(o.root, i.as);
      // The mount points, made here so restic's paths exist whatever the helper does.
      if (i.kind === "dir") mkdirSync(target, { recursive: true, mode: 0o700 });
      else {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        closeSync(openSync(target, "a", 0o600));
      }
      view.binds.push({ source: i.source, target });
    }
    for (const x of o.exclude) {
      const owner = items
        .filter((i) => i.kind === "dir" && inside(x, i.source))
        .sort((a, b) => b.source.length - a.source.length)[0];
      if (!owner) continue;
      const at = join(o.root, owner.as, relative(owner.source, x));
      // A copy placed where the live file was is not left out with it.
      if (!targets.has(at)) view.excludes.push(escapeGlob(at));
    }
    return view;
  }
  const skip = new Set(o.exclude);
  for (const i of items) {
    const target = join(o.root, i.as);
    if (i.kind === "file") placeFile(i.source, target, view, o.root);
    else placeDir(i.source, target, skip, view, o.root);
  }
  return view;
}

function placeFile(source: string, target: string, view: View, root: string): void {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  rmSync(target, { force: true });
  try {
    linkSync(source, target);
    view.linked += 1;
    return;
  } catch {
    // Another disk, or a file this account may not link: copy it.
  }
  try {
    copyFileSync(source, target, constants.COPYFILE_FICLONE);
    view.copied += 1;
  } catch {
    view.unreadable.push(relative(root, target).split(sep).join("/"));
  }
}

function placeDir(source: string, target: string, skip: Set<string>, view: View, root: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(source);
  } catch {
    return;
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  let names: string[] = [];
  try {
    names = readdirSync(source);
  } catch {
    view.unreadable.push(relative(root, target).split(sep).join("/"));
  }
  for (const name of names) {
    const from = join(source, name);
    if (skip.has(from)) continue;
    const to = join(target, name);
    let s: ReturnType<typeof lstatSync>;
    try {
      s = lstatSync(from);
    } catch {
      continue;
    }
    if (s.isDirectory()) placeDir(from, to, skip, view, root);
    else if (s.isFile()) placeFile(from, to, view, root);
    else if (s.isSymbolicLink()) {
      try {
        symlinkSync(readlinkSync(from), to);
      } catch {
        view.unreadable.push(relative(root, to).split(sep).join("/"));
      }
    }
    // Sockets, devices and pipes are never backed up.
  }
  try {
    chmodSync(target, st.mode & 0o7777);
    utimesSync(target, st.atime, st.mtime);
  } catch {
    // The folder's own metadata is best effort.
  }
}

/** Empties the staging folder after a run. In binds mode the view holds only empty mount points. */
export function removeView(root: string): void {
  rmSync(root, { recursive: true, force: true });
}
