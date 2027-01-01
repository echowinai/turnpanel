import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, sep } from "node:path";
import { ApiError } from "@turnpanel/api";
import { open as openSecret, seal } from "../secrets/cipher.js";
import { secretAad } from "../secrets/store.js";
import { Database } from "../storage/database.js";

/**
 * A space's files as one package, for moves and backups (cluster.md section 6): its folder, database,
 * data disk and app databases. The space database is copied consistently (never its -wal and -shm
 * files), and its secrets travel as ciphertext under a key made for the transfer or the backup, never
 * under the node's own secret key and never as plaintext (secrets.md section 4).
 */

export interface PackageFile {
  /** Path inside the package, with forward slashes. */
  path: string;
  size: number;
  mode: number;
  sha256: string;
  /** Where the bytes are on this machine. */
  source: string;
}

export interface SpacePackage {
  files: PackageFile[];
  /** Directories that hold no file, so empty folders survive. */
  dirs: string[];
  /** Removes the temporary copy of the space database. */
  cleanup(): void;
}

/** Things that exist only while a space runs and mean nothing on another machine. */
/** Chromium regenerates these caches; cookies and other profile data remain part of the package. */
export function isVolatileBrowserPath(path: string): boolean {
  if (!path.startsWith("browser/")) return false;
  // Chromium's atomic-write temporary files may disappear between enumeration and opening.
  if (/(?:^|\/)\.(?:com\.google\.chrome|org\.chromium\.)[^/]*(?:\/|$)/i.test(path)) return true;
  return /^browser\/(?:Default\/)?(?:Cache|Code Cache|GPUCache|GPUPersistentCache|DawnCache|DawnGraphiteCache|GrShaderCache|ShaderCache|SCT Auditing Pending Reports)(?:\/|$)/.test(
    path,
  );
}

function skipped(relativePath: string, name: string): boolean {
  const first = relativePath.split("/")[0];
  return (
    first === "run" ||
    isVolatileBrowserPath(relativePath) ||
    // A container's data folder is owned by its own uids, which the server can't read (space-runtime.md §9.3).
    relativePath === "disks/data" ||
    relativePath.startsWith("disks/data/") ||
    name.endsWith(".sock") ||
    name.endsWith(".pid") ||
    relativePath === "space.db-wal" ||
    relativePath === "space.db-shm"
  );
}

export function hashFile(path: string, onChunk?: (size: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (c) => {
        h.update(c);
        onChunk?.(c.length);
      })
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

/** Re-encrypts every secret row from one key to another, in place. Fails loudly if a row can't be opened. */
export function rewrapSecrets(db: Database, spaceId: string, from: Buffer, to: Buffer): number {
  const rows = db.all<{ id: string; ciphertext: Uint8Array; nonce: Uint8Array }>(
    "select id, ciphertext, nonce from secrets",
  );
  db.transaction(() => {
    for (const r of rows) {
      const aad = secretAad(spaceId, r.id);
      const plain = openSecret(Buffer.from(r.ciphertext), Buffer.from(r.nonce), from, aad);
      const sealed = seal(plain, to, aad);
      db.run("update secrets set ciphertext = ?, nonce = ? where id = ?", [
        sealed.ciphertext,
        sealed.nonce,
        r.id,
      ]);
    }
  });
  return rows.length;
}

export interface BuildOptions {
  spaceId: string;
  spaceDir: string;
  nodeSecretKey: Buffer;
  /** The key the secrets are re-encrypted under inside the package. */
  packageKey: Buffer;
  /** Moves can't take shared host folders along; their rows are dropped from the copy. */
  dropHostFolders?: boolean;
  refuseLinks?: boolean;
  onHash?: (processed: number, total: number) => void;
}

export async function buildSpacePackage(opts: BuildOptions): Promise<SpacePackage> {
  if (!existsSync(opts.spaceDir)) {
    throw new ApiError("not_found", `The space's folder ${opts.spaceDir} isn't on this node.`);
  }
  const tmp = mkdtempSync(join(tmpdir(), "tp-package-"));
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const found: { path: string; source: string }[] = [];
    const dirs: string[] = [];
    const walk = (dir: string): void => {
      const entries = readdirSync(dir, { withFileTypes: true });
      if (entries.length === 0 && dir !== opts.spaceDir) dirs.push(toPosix(relative(opts.spaceDir, dir)));
      for (const e of entries) {
        const full = join(dir, e.name);
        const rel = toPosix(relative(opts.spaceDir, full));
        if (skipped(rel, e.name)) continue;
        if (opts.refuseLinks && e.isSymbolicLink())
          throw new ApiError(
            "conflict",
            `Cannot preserve a host-side symbolic link in ${rel}. Resolve the link before converting.`,
          );
        if (e.isDirectory()) walk(full);
        else if (e.isFile()) found.push({ path: rel, source: full });
      }
    };
    walk(opts.spaceDir);

    const files: PackageFile[] = [];
    for (const f of found) {
      let source = f.source;
      if (f.path === "space.db") {
        source = join(tmp, "space.db");
        copyDatabase(f.source, source, opts);
      }
      const st = statSync(source);
      let processed = 0;
      const report = f.path === "disks/data.img" ? opts.onHash : undefined;
      files.push({
        path: f.path,
        size: st.size,
        mode: st.mode & 0o777,
        sha256: await hashFile(
          source,
          report
            ? (size) => {
                processed += size;
                report(processed, st.size);
              }
            : undefined,
        ),
        source,
      });
    }
    return { files, dirs, cleanup };
  } catch (e) {
    cleanup();
    throw e;
  }
}

function copyDatabase(from: string, to: string, opts: BuildOptions): void {
  const db = Database.open(from, { kind: "space" });
  try {
    db.exec(`vacuum into '${to.replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
  const copy = Database.open(to, { kind: "space" });
  try {
    rewrapSecrets(copy, opts.spaceId, opts.nodeSecretKey, opts.packageKey);
    if (opts.dropHostFolders) copy.run("delete from host_folders");
    // Fold the changes into the main file so the package has no -wal beside it.
    copy.exec("pragma wal_checkpoint(truncate)");
  } finally {
    copy.close();
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(`${to}${suffix}`, { force: true });
}

/** Rejects paths that would escape the folder they are written under. */
export function safePackagePath(path: string): string {
  const clean = posix.normalize(path);
  if (
    !path ||
    clean.startsWith("/") ||
    clean === ".." ||
    clean.startsWith("../") ||
    path.includes("\0") ||
    path.includes("\\")
  ) {
    throw new ApiError(
      "invalid_input",
      `The package has an unsafe path (${JSON.stringify(path)}) and was refused.`,
    );
  }
  return clean;
}

export function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** Creates the files a package describes, empty and sized, so chunks can be written in place. */
export function preallocate(
  root: string,
  files: Pick<PackageFile, "path" | "size" | "mode">[],
  dirs: string[],
): void {
  mkdirSync(root, { recursive: true });
  for (const d of dirs) mkdirSync(join(root, safePackagePath(d)), { recursive: true });
  for (const f of files) {
    const target = join(root, safePackagePath(f.path));
    mkdirSync(dirname(target), { recursive: true });
    if (!existsSync(target)) {
      const fd = openSync(target, "w");
      closeSync(fd);
    }
    // A file made longer by truncation is sparse, which keeps a mostly empty data disk small.
    const fd = openSync(target, "r+");
    try {
      ftruncateSync(fd, f.size);
    } finally {
      closeSync(fd);
    }
  }
}

/** Reads `length` bytes at `offset`. */
export function readRange(path: string, offset: number, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, offset);
    return n === length ? buf : buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/**
 * Puts a received package in place as the space's folder: re-encrypts its secrets for this node, then
 * renames it into `<data>/spaces/<spaceId>`. An existing folder is set aside, never overwritten.
 */
export function installSpacePackage(opts: {
  stagingDir: string;
  finalDir: string;
  spaceId: string;
  nodeSecretKey: Buffer;
  packageKey: Buffer;
  /** Where a folder that was already there goes. */
  setAsideDir: string;
}): void {
  const db = join(opts.stagingDir, "space.db");
  if (existsSync(db)) {
    const handle = Database.open(db, { kind: "space" });
    try {
      rewrapSecrets(handle, opts.spaceId, opts.packageKey, opts.nodeSecretKey);
      handle.exec("pragma wal_checkpoint(truncate)");
    } finally {
      handle.close();
    }
  }
  if (existsSync(opts.finalDir)) {
    mkdirSync(opts.setAsideDir, { recursive: true });
    renameSync(opts.finalDir, join(opts.setAsideDir, `${opts.spaceId}-${Date.now()}`));
  }
  mkdirSync(dirname(opts.finalDir), { recursive: true });
  renameSync(opts.stagingDir, opts.finalDir);
  chmodSync(opts.finalDir, 0o755);
}
