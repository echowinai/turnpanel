import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { ApiError } from "@turnpanel/api";
import { unwrap, wrapForNode } from "../secrets/workspace-key.js";
import { Database } from "../storage/database.js";
import { type Directory, dir } from "./directory.js";
import {
  buildSpacePackage,
  installSpacePackage,
  isVolatileBrowserPath,
  rewrapSecrets,
  safePackagePath,
  toPosix,
} from "./space-package.js";

/**
 * Backups (cluster.md section 6): an encrypted archive of the data folder or of one space.
 *
 * The archive is gzip-compressed and then encrypted in 1 MiB frames with AES-256-GCM, each frame
 * bound to its position and to the header, so a frame can't be moved, dropped or replaced. The key is
 * the workspace's backup key (derived from the workspace data key), or one derived from a passphrase
 * for a backup that has to be restorable on a machine that has nothing of the workspace.
 *
 * Space secrets are stored as ciphertext under the backup key, never under the node's secret key and
 * never as plaintext; restoring re-encrypts them for the restoring node (secrets.md section 4).
 */

const MAGIC = Buffer.from("TPBK1\n");
const FRAME_BYTES = 1024 * 1024;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Top-level folders of the data folder that a backup leaves out: they can be rebuilt or are huge. */
const EXCLUDED = new Set(["run", "models", "incoming", "backups", "tmp", "cache"]);

interface Header {
  v: 1;
  keyKind: "workspace" | "passphrase";
  /** Base64 scrypt salt, for a passphrase backup. */
  salt?: string;
  createdAt: string;
  kind: "data" | "space";
}

interface Meta {
  kind: "data" | "space";
  nodeId: string;
  createdAt: string;
  /** Paths of space databases whose secrets are under the backup key. */
  rewrapped: { path: string; spaceId: string }[];
  /** Data backups carry the workspace data key, so a restore on a bare machine can unlock the workspace. */
  dataKey?: string;
  spaceId?: string;
  /** The space's directory row, so a restore can recreate it. */
  spaceRow?: Record<string, unknown>;
}

export function workspaceBackupKey(dataKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", dataKey, "turnpanel-backup-v1", "backup", 32));
}

function passphraseKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
}

/** The workspace data key as this node holds it, read from the directory without changing anything. */
export function readDataKey(dataDir: string, nodeSecretKey: Buffer): Buffer {
  if (!existsSync(join(dataDir, "node", "node.json")) || !existsSync(join(dataDir, "cluster.db"))) {
    throw new ApiError(
      "invalid_input",
      "This backup is locked with the organization's key, which this machine doesn't have. Give the organization data key from a node that is still in the organization, or use a backup made with a passphrase.",
    );
  }
  const info = JSON.parse(readFileSync(join(dataDir, "node", "node.json"), "utf8")) as { id: string };
  const db = Database.open(join(dataDir, "cluster.db"), { kind: "cluster" });
  try {
    const row = db.get<{ wrapped_data_key: Uint8Array }>(
      "select wrapped_data_key from node_keys where node_id = ?",
      [info.id],
    );
    if (!row)
      throw new ApiError(
        "not_found",
        "This node holds no copy of the organization key, so it can't make a backup the organization can open. Use a passphrase.",
      );
    const packed = Buffer.from(row.wrapped_data_key);
    return unwrap(
      { nonce: packed.subarray(0, NONCE_BYTES), wrapped: packed.subarray(NONCE_BYTES) },
      nodeSecretKey,
      info.id,
    );
  } finally {
    db.close();
  }
}

export interface CreateBackupOptions {
  dataDir: string;
  /** Where the archive is written. */
  out: string;
  nodeSecretKey: Buffer;
  /** Back up one space instead of the whole data folder. */
  space?: string;
  /** The workspace data key, for a backup the workspace's own key opens. */
  dataKey?: Buffer;
  /** A passphrase instead of the workspace key. */
  passphrase?: string;
  /** Reads the space's row in the directory for a space backup. */
  directory?: Directory;
  clock?: () => Date;
}

export interface BackupResult {
  path: string;
  kind: "data" | "space";
  bytes: number;
  files: number;
  keyKind: "workspace" | "passphrase";
}

export async function createBackup(opts: CreateBackupOptions): Promise<BackupResult> {
  const createdAt = (opts.clock ?? (() => new Date()))().toISOString();
  const kind = opts.space ? "space" : "data";
  let key: Buffer;
  const header: Header = { v: 1, keyKind: "workspace", createdAt, kind };
  if (opts.passphrase) {
    if (opts.passphrase.length < 8)
      throw new ApiError("invalid_input", "Use a passphrase of at least 8 characters.");
    const salt = randomBytes(16);
    header.keyKind = "passphrase";
    header.salt = salt.toString("base64");
    key = passphraseKey(opts.passphrase, salt);
  } else {
    const dataKey = opts.dataKey ?? readDataKey(opts.dataDir, opts.nodeSecretKey);
    key = workspaceBackupKey(dataKey);
  }
  const dataKey =
    opts.dataKey ?? (kind === "data" ? readDataKey(opts.dataDir, opts.nodeSecretKey) : undefined);
  const nodeId = (JSON.parse(readFileSync(join(opts.dataDir, "node", "node.json"), "utf8")) as { id: string })
    .id;

  const entries: { path: string; source: string; mode: number; size: number }[] = [];
  const dirs: string[] = [];
  const cleanups: (() => void)[] = [];
  const meta: Meta = {
    kind,
    nodeId,
    createdAt,
    rewrapped: [],
    ...(kind === "data" && dataKey ? { dataKey: dataKey.toString("base64") } : {}),
  };

  try {
    if (opts.space) {
      const spaceDir = join(opts.dataDir, "spaces", opts.space);
      const pkg = await buildSpacePackage({
        spaceId: opts.space,
        spaceDir,
        nodeSecretKey: opts.nodeSecretKey,
        packageKey: key,
      });
      cleanups.push(pkg.cleanup);
      for (const f of pkg.files)
        entries.push({ path: `space/${f.path}`, source: f.source, mode: f.mode, size: f.size });
      for (const d of pkg.dirs) dirs.push(`space/${d}`);
      meta.spaceId = opts.space;
      if (pkg.files.some((f) => f.path === "space.db"))
        meta.rewrapped.push({ path: "space/space.db", spaceId: opts.space });
      const row = opts.directory?.db.get<Record<string, unknown>>("select * from spaces where id = ?", [
        opts.space,
      ]);
      if (row) meta.spaceRow = row;
    } else {
      const tmp = mkdtempSync(join(tmpdir(), "tp-backup-"));
      cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
      // The cluster database, consistently.
      const clusterPath = join(opts.dataDir, "cluster.db");
      if (existsSync(clusterPath)) {
        const copy = join(tmp, "cluster.db");
        const db = Database.open(clusterPath, { kind: "cluster" });
        try {
          db.exec(`vacuum into '${copy.replaceAll("'", "''")}'`);
        } finally {
          db.close();
        }
        entries.push({ path: "cluster.db", source: copy, mode: 0o600, size: statSync(copy).size });
      }
      const spacesDir = join(opts.dataDir, "spaces");
      const handled = new Set<string>();
      if (existsSync(spacesDir)) {
        for (const e of readdirSync(spacesDir, { withFileTypes: true })) {
          if (!e.isDirectory() || e.name.startsWith(".")) continue;
          const pkg = await buildSpacePackage({
            spaceId: e.name,
            spaceDir: join(spacesDir, e.name),
            nodeSecretKey: opts.nodeSecretKey,
            packageKey: key,
          });
          cleanups.push(pkg.cleanup);
          handled.add(`spaces/${e.name}`);
          for (const f of pkg.files)
            entries.push({
              path: `spaces/${e.name}/${f.path}`,
              source: f.source,
              mode: f.mode,
              size: f.size,
            });
          for (const d of pkg.dirs) dirs.push(`spaces/${e.name}/${d}`);
          if (pkg.files.some((f) => f.path === "space.db")) {
            meta.rewrapped.push({ path: `spaces/${e.name}/space.db`, spaceId: e.name });
          }
        }
      }
      const walk = (folder: string): void => {
        for (const e of readdirSync(folder, { withFileTypes: true })) {
          const full = join(folder, e.name);
          const rel = toPosix(relative(opts.dataDir, full));
          const top = rel.split("/")[0] as string;
          if (EXCLUDED.has(top) || top === "spaces" || rel === "cluster.db" || rel.startsWith("cluster.db-"))
            continue;
          // Logs are this node's diagnostics, written continuously, not workspace data (health.md §3).
          if (rel === "node/logs" || rel.startsWith("node/logs/")) continue;
          if (top === "super" && isVolatileBrowserPath(rel.split("/").slice(2).join("/"))) continue;
          if (e.isDirectory()) walk(full);
          else if (e.isFile())
            entries.push({
              path: rel,
              source: full,
              mode: statSync(full).mode & 0o777,
              size: statSync(full).size,
            });
        }
      };
      walk(opts.dataDir);
    }

    mkdirSync(dirname(opts.out), { recursive: true });
    const headerBytes = Buffer.from(JSON.stringify(header));
    const out = createWriteStream(opts.out, { mode: 0o600 });
    const prefix = Buffer.alloc(MAGIC.length + 4);
    MAGIC.copy(prefix);
    prefix.writeUInt32LE(headerBytes.length, MAGIC.length);
    out.write(prefix);
    out.write(headerBytes);
    const binding = createHash("sha256").update(headerBytes).digest("hex");
    await pipeline(
      Readable.from(archiveRecords(meta, entries, dirs)),
      createGzip({ level: 6 }),
      encryptFrames(key, binding),
      out,
    );
    chmodSync(opts.out, 0o600);
    return {
      path: opts.out,
      kind,
      bytes: statSync(opts.out).size,
      files: entries.length,
      keyKind: header.keyKind,
    };
  } catch (e) {
    rmSync(opts.out, { force: true });
    throw e;
  } finally {
    for (const c of cleanups) c();
  }
}

async function* archiveRecords(
  meta: Meta,
  entries: { path: string; source: string; mode: number; size: number }[],
  dirs: string[],
): AsyncGenerator<Buffer> {
  yield Buffer.from(`${JSON.stringify({ meta })}\n`);
  for (const d of dirs) yield Buffer.from(`${JSON.stringify({ d })}\n`);
  for (const e of entries) {
    yield Buffer.from(`${JSON.stringify({ p: e.path, s: e.size, m: e.mode })}\n`);
    let sent = 0;
    for await (const chunk of createReadStream(e.source)) {
      sent += (chunk as Buffer).length;
      yield chunk as Buffer;
    }
    if (sent !== e.size) {
      throw new ApiError(
        "unavailable",
        `${e.path} changed while it was being backed up. Stop what is writing to it (or the space) and run the backup again.`,
      );
    }
  }
  yield Buffer.from(`${JSON.stringify({ end: true })}\n`);
}

function frameAad(binding: string, index: number): Buffer {
  return Buffer.from(`tpbk1:${binding}:${index}`);
}

function encryptFrames(key: Buffer, binding: string): Transform {
  let index = 0;
  let pending = Buffer.alloc(0);
  const emit = (self: Transform, plain: Buffer): void => {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(frameAad(binding, index));
    index += 1;
    const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    const len = Buffer.alloc(4);
    len.writeUInt32LE(NONCE_BYTES + body.length);
    self.push(Buffer.concat([len, nonce, body]));
  };
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= FRAME_BYTES) {
        emit(this, pending.subarray(0, FRAME_BYTES));
        pending = pending.subarray(FRAME_BYTES);
      }
      cb();
    },
    flush(cb) {
      if (pending.length > 0) emit(this, pending);
      cb();
    },
  });
}

function decryptFrames(key: Buffer, binding: string): Transform {
  let index = 0;
  let buf = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      buf = Buffer.concat([buf, chunk]);
      try {
        while (buf.length >= 4) {
          const len = buf.readUInt32LE(0);
          if (len < NONCE_BYTES + TAG_BYTES || len > FRAME_BYTES + 1024) throw new Error("bad frame");
          if (buf.length < 4 + len) break;
          const frame = buf.subarray(4, 4 + len);
          buf = buf.subarray(4 + len);
          const decipher = createDecipheriv("aes-256-gcm", key, frame.subarray(0, NONCE_BYTES));
          decipher.setAAD(frameAad(binding, index));
          index += 1;
          decipher.setAuthTag(frame.subarray(frame.length - TAG_BYTES));
          this.push(
            Buffer.concat([
              decipher.update(frame.subarray(NONCE_BYTES, frame.length - TAG_BYTES)),
              decipher.final(),
            ]),
          );
        }
        cb();
      } catch {
        cb(
          new ApiError(
            "invalid_input",
            "The backup can't be read: the key or passphrase is wrong, or the file was damaged or changed.",
          ),
        );
      }
    },
    flush(cb) {
      cb(
        buf.length > 0
          ? new ApiError(
              "invalid_input",
              "The backup file is cut short. Copy it again or use another backup.",
            )
          : null,
      );
    },
  });
}

/** Pulls lines and exact byte counts out of a stream of buffers. */
class ByteReader {
  private buf = Buffer.alloc(0);
  private done = false;
  private readonly it: AsyncIterator<Buffer>;
  constructor(stream: AsyncIterable<Buffer>) {
    this.it = stream[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const n = await this.it.next();
    if (n.done) {
      this.done = true;
      return false;
    }
    this.buf = Buffer.concat([this.buf, n.value]);
    return true;
  }

  async line(): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf(10);
      if (i >= 0) {
        const s = this.buf.subarray(0, i).toString("utf8");
        this.buf = this.buf.subarray(i + 1);
        return s;
      }
      if (!(await this.fill())) throw new ApiError("invalid_input", "The backup is cut short.");
    }
  }

  async bytes(n: number, sink: (b: Buffer) => void): Promise<void> {
    let left = n;
    while (left > 0) {
      if (this.buf.length === 0 && !(await this.fill()))
        throw new ApiError("invalid_input", "The backup is cut short.");
      const take = Math.min(left, this.buf.length);
      sink(this.buf.subarray(0, take));
      this.buf = this.buf.subarray(take);
      left -= take;
    }
  }
}

export interface RestoreBackupOptions {
  file: string;
  dataDir: string;
  nodeSecretKey: Buffer;
  dataKey?: Buffer;
  passphrase?: string;
  /** For a space restore on a running node: makes this node the space's home. */
  directory?: Directory;
  selfId?: string;
}

export interface RestoreResult {
  kind: "data" | "space";
  /** The spaces now on this node. */
  spaces: string[];
}

export async function restoreBackup(opts: RestoreBackupOptions): Promise<RestoreResult> {
  const fd = openSync(opts.file, "r");
  let headerBytes: Buffer;
  let offset: number;
  try {
    const prefix = Buffer.alloc(MAGIC.length + 4);
    readSync(fd, prefix, 0, prefix.length, 0);
    if (!prefix.subarray(0, MAGIC.length).equals(MAGIC)) {
      throw new ApiError("invalid_input", `${opts.file} isn't a TurnPanel backup.`);
    }
    const len = prefix.readUInt32LE(MAGIC.length);
    headerBytes = Buffer.alloc(len);
    readSync(fd, headerBytes, 0, len, prefix.length);
    offset = prefix.length + len;
  } finally {
    closeSync(fd);
  }
  const header = JSON.parse(headerBytes.toString("utf8")) as Header;
  let key: Buffer;
  if (header.keyKind === "passphrase") {
    if (!opts.passphrase)
      throw new ApiError(
        "invalid_input",
        "This backup is protected by a passphrase. Give it with --passphrase.",
      );
    key = passphraseKey(opts.passphrase, Buffer.from(header.salt ?? "", "base64"));
  } else {
    const dataKey = opts.dataKey ?? readDataKey(opts.dataDir, opts.nodeSecretKey);
    key = workspaceBackupKey(dataKey);
  }
  const binding = createHash("sha256").update(headerBytes).digest("hex");

  const staging = join(opts.dataDir, `.restore-${Date.now()}`);
  mkdirSync(staging, { recursive: true });
  try {
    // `pipeline` carries a failure in any stage (a wrong key, a damaged frame, a cut-short file) to the reader.
    const plain = new PassThrough();
    pipeline(
      createReadStream(opts.file, { start: offset }),
      decryptFrames(key, binding),
      createGunzip(),
      plain,
    ).catch((e) => plain.destroy(e instanceof Error ? e : new Error(String(e))));
    const reader = new ByteReader(plain as unknown as AsyncIterable<Buffer>);
    let meta: Meta | undefined;
    for (;;) {
      const rec = JSON.parse(await reader.line()) as {
        meta?: Meta;
        d?: string;
        p?: string;
        s?: number;
        m?: number;
        end?: boolean;
      };
      if (rec.end) break;
      if (rec.meta) {
        meta = rec.meta;
      } else if (rec.d !== undefined) {
        mkdirSync(join(staging, safePackagePath(rec.d)), { recursive: true });
      } else if (rec.p !== undefined && rec.s !== undefined) {
        const target = join(staging, safePackagePath(rec.p));
        mkdirSync(dirname(target), { recursive: true });
        const wfd = openSync(target, "w", (rec.m ?? 0o600) & 0o777 || 0o600);
        try {
          await reader.bytes(rec.s, (b) => void writeSync(wfd, b));
        } finally {
          closeSync(wfd);
        }
      }
    }
    if (!meta) throw new ApiError("invalid_input", "The backup has no description of what it holds.");
    return await place(staging, meta, key, opts);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

async function place(
  staging: string,
  meta: Meta,
  backupKey: Buffer,
  opts: RestoreBackupOptions,
): Promise<RestoreResult> {
  if (meta.kind === "space") {
    const spaceId = meta.spaceId as string;
    const finalDir = join(opts.dataDir, "spaces", spaceId);
    if (existsSync(finalDir)) {
      throw new ApiError(
        "invalid_input",
        `Space ${spaceId} already has files on this node. Move them aside or archive the space first, then restore again.`,
      );
    }
    installSpacePackage({
      stagingDir: join(staging, "space"),
      finalDir,
      spaceId,
      nodeSecretKey: opts.nodeSecretKey,
      packageKey: backupKey,
      setAsideDir: join(opts.dataDir, "spaces", ".replaced"),
    });
    if (opts.directory && opts.selfId) await makeHome(opts.directory, opts.selfId, spaceId, meta.spaceRow);
    return { kind: "space", spaces: [spaceId] };
  }

  // A whole data folder is restored into an empty one, before the server starts.
  const existing = existsSync(opts.dataDir)
    ? readdirSync(opts.dataDir).filter((n) => !n.startsWith(".restore-"))
    : [];
  if (existing.length > 0) {
    throw new ApiError(
      "invalid_input",
      `The data folder ${opts.dataDir} isn't empty. Restore into a new, empty folder, or move this one aside first.`,
    );
  }
  for (const r of meta.rewrapped) {
    const db = Database.open(join(staging, r.path), { kind: "space" });
    try {
      rewrapSecrets(db, r.spaceId, backupKey, opts.nodeSecretKey);
      db.exec("pragma wal_checkpoint(truncate)");
    } finally {
      db.close();
    }
  }
  if (meta.dataKey && existsSync(join(staging, "cluster.db"))) {
    // This node's wrapping of the workspace key, in case this machine's secret key is not the one the backup was made with.
    const nodeInfo = JSON.parse(readFileSync(join(staging, "node", "node.json"), "utf8")) as { id: string };
    const db = Database.open(join(staging, "cluster.db"), { kind: "cluster" });
    try {
      const w = wrapForNode(Buffer.from(meta.dataKey, "base64"), opts.nodeSecretKey, nodeInfo.id);
      db.run("insert or replace into node_keys (node_id, wrapped_data_key) values (?, ?)", [
        nodeInfo.id,
        Buffer.concat([w.nonce, w.wrapped]),
      ]);
    } finally {
      db.close();
    }
  }
  mkdirSync(opts.dataDir, { recursive: true });
  for (const name of readdirSync(staging)) renameSync(join(staging, name), join(opts.dataDir, name));
  const spaces = existsSync(join(opts.dataDir, "spaces"))
    ? readdirSync(join(opts.dataDir, "spaces"), { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith("."))
        .map((e) => e.name)
    : [];
  return { kind: "data", spaces };
}

/** A restored space's home becomes the node it was restored on. */
async function makeHome(
  directory: Directory,
  selfId: string,
  spaceId: string,
  row: Record<string, unknown> | undefined,
): Promise<void> {
  const present = directory.db.get<{ id: string }>("select id from spaces where id = ?", [spaceId]);
  if (present) {
    await directory.write([dir.update("spaces", { home_node_id: selfId }, { id: spaceId })]);
    return;
  }
  if (!row) {
    throw new ApiError(
      "not_found",
      `The organization has no space ${spaceId} and the backup doesn't describe it, so it can't be attached. Restore the organization's directory first.`,
    );
  }
  const values = { ...row, home_node_id: selfId } as Record<string, string | number | null>;
  await directory.write([dir.insert("spaces", values)]);
}
