import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import type { V1Layout } from "./paths.js";

/**
 * The manifest of v1 data, written before anything changes (docs/specs/v1-migration.md section 2):
 * every file the importer reads, with its size and SHA-256. Verification compares against it, and
 * so does the check that v1's folder was left untouched. A file over 256 MiB (model weights) is
 * hashed by its size and its first and last MiB, marked `partial`, so surveying doesn't read
 * tens of gigabytes twice.
 */

export interface ManifestFile {
  /** Index into `folders`. */
  folder: number;
  /** Path under that folder, with `/` separators. */
  path: string;
  size: number;
  sha256: string;
  hash: "full" | "partial";
}

export interface Manifest {
  version: 1;
  createdAt: string;
  folders: string[];
  files: ManifestFile[];
  totalBytes: number;
}

const PARTIAL_OVER = 256 * 1024 * 1024;
const EDGE = 1024 * 1024;
const SKIP_DIRS = new Set(["node_modules", ".git", ".venv", "__pycache__", ".migration"]);
/** Electron's browser caches and the like are not v1 data. */
const APP_DATA_SKIP = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "Crashpad",
  "blob_storage",
  "Partitions",
  "Session Storage",
  "Local Storage",
  "IndexedDB",
  "Network",
  "logs",
]);
const APP_DATA_FILES =
  /^(settings|users|schedules|mcp-servers|mcp-revisions|skills|skill-revisions|notifications|profiles|web-push-vapid|web-push-subscriptions|webhook-secrets|webhook-state|secret-key)\.json$|^secret-key$/;
const APP_DATA_DIRS = new Set([
  "models",
  "chat-attachments",
  "extensions",
  "state",
  "supertonic",
  "stt",
  "voice",
  "dictation",
  "secrets",
  "profiles",
]);

function* walk(root: string, skip: (name: string, depth: number) => boolean, depth = 0): Generator<string> {
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (skip(name, depth)) continue;
    const p = join(root, name);
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(p);
    } catch {
      continue;
    }
    if (info.isDirectory()) yield* walk(p, skip, depth + 1);
    else if (info.isFile()) yield p;
  }
}

export async function hashFile(
  path: string,
  size: number,
): Promise<{ sha256: string; hash: "full" | "partial" }> {
  const h = createHash("sha256");
  if (size <= PARTIAL_OVER) {
    for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
    return { sha256: h.digest("hex"), hash: "full" };
  }
  h.update(String(size));
  for await (const chunk of createReadStream(path, { start: 0, end: EDGE - 1 })) h.update(chunk as Buffer);
  for await (const chunk of createReadStream(path, { start: size - EDGE, end: size - 1 }))
    h.update(chunk as Buffer);
  return { sha256: h.digest("hex"), hash: "partial" };
}

/** Every file the importer will read, in a stable order. */
export function listV1Files(layout: V1Layout): { folder: number; abs: string }[] {
  const folders = manifestFolders(layout);
  const out: { folder: number; abs: string }[] = [];
  folders.forEach((root, folder) => {
    const isAppData = root === layout.appData;
    const skip = (name: string, depth: number): boolean => {
      if (SKIP_DIRS.has(name)) return true;
      if (!isAppData) return false;
      if (depth === 0) {
        const isDir = (() => {
          try {
            return statSync(join(root, name)).isDirectory();
          } catch {
            return false;
          }
        })();
        return isDir ? !APP_DATA_DIRS.has(name) : !APP_DATA_FILES.test(name);
      }
      return APP_DATA_SKIP.has(name);
    };
    for (const abs of walk(root, skip)) out.push({ folder, abs });
  });
  return out;
}

export const manifestFolders = (layout: V1Layout): string[] => layout.folders;

export async function buildManifest(
  layout: V1Layout,
  now: string,
  progress: (done: number, total: number) => void,
): Promise<Manifest> {
  const folders = manifestFolders(layout);
  const found = listV1Files(layout);
  const files: ManifestFile[] = [];
  let total = 0;
  for (const [i, f] of found.entries()) {
    const size = statSync(f.abs).size;
    const { sha256, hash } = await hashFile(f.abs, size);
    files.push({
      folder: f.folder,
      path: relative(folders[f.folder] as string, f.abs)
        .split(sep)
        .join("/"),
      size,
      sha256,
      hash,
    });
    total += size;
    progress(i + 1, found.length);
  }
  return { version: 1, createdAt: now, folders, files, totalBytes: total };
}

export function manifestPath(dataDir: string): string {
  return join(dataDir, "migration", "manifest.json");
}

export function writeManifest(dataDir: string, manifest: Manifest): void {
  const file = manifestPath(dataDir);
  mkdirSync(join(dataDir, "migration"), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  renameSync(tmp, file);
}

export function readManifest(dataDir: string): Manifest | undefined {
  const file = manifestPath(dataDir);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

/** Compares v1's files with the manifest: anything missing, resized or changed means v1 was touched. */
export async function checkUntouched(manifest: Manifest): Promise<{ ok: boolean; problems: string[] }> {
  const problems: string[] = [];
  for (const f of manifest.files) {
    const abs = join(manifest.folders[f.folder] as string, ...f.path.split("/"));
    let size: number;
    try {
      size = statSync(abs).size;
    } catch {
      problems.push(`${abs} is gone`);
      continue;
    }
    if (size !== f.size) {
      problems.push(`${abs} changed size`);
      continue;
    }
    const { sha256 } = await hashFile(abs, size);
    if (sha256 !== f.sha256) problems.push(`${abs} changed`);
  }
  return { ok: problems.length === 0, problems };
}
