import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { z } from "zod";
import type { NodeLinks, PeerRecord } from "./links.js";
import { hashFile, type PackageFile, preallocate, readRange, safePackagePath } from "./space-package.js";

/**
 * Bulk transfers (cluster.md section 4): HTTPS requests on the same mutual TLS as the node link,
 * chunked, resumable and checked by hash. Used for space moves; backups reuse the same package.
 *
 * The receiver keeps a transfer in `<data>/incoming/<id>/` with a progress file. A sender that
 * restarts (or a connection that drops) asks where each file got to and carries on from there. A
 * chunk is acknowledged only after it is on disk, and the receiver checks every file's SHA-256 before
 * anything is installed.
 */

export const CHUNK_BYTES = 4 * 1024 * 1024;

const beginBody = z.object({
  id: z.string().regex(/^[\w.-]{1,120}$/),
  kind: z.string(),
  spaceId: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      size: z.number().int().nonnegative(),
      mode: z.number().int(),
      sha256: z.string(),
    }),
  ),
  dirs: z.array(z.string()),
});
type BeginBody = z.infer<typeof beginBody>;

interface TransferState {
  meta: BeginBody;
  fromNode: string;
  /** Random key the sender re-encrypts the space's secrets under; only the two ends ever hold it. */
  transferKey: string;
  progress: Record<string, number>;
}

export interface BulkHandlers {
  /** Refuses a transfer before anything is stored (for example, the space already lives here). */
  accept(meta: { id: string; kind: string; spaceId: string }, from: PeerRecord): void;
  /** Called once every file is on disk and verified. */
  install(args: {
    stagingDir: string;
    spaceId: string;
    transferKey: Buffer;
    kind: string;
    from: PeerRecord;
  }): Promise<void>;
}

export class BulkReceiver {
  constructor(
    links: NodeLinks,
    private readonly incomingDir: string,
    private readonly handlers: BulkHandlers,
  ) {
    links.route("/bulk/", (req, res, ctx) => this.onHttp(req, res, ctx.url, ctx.peer as PeerRecord));
  }

  private dir(id: string): string {
    if (!/^[\w.-]{1,120}$/.test(id)) throw new ApiError("invalid_input", "That transfer id isn't valid.");
    return join(this.incomingDir, id);
  }

  private state(id: string): TransferState {
    const file = join(this.dir(id), "state.json");
    if (!existsSync(file))
      throw new ApiError("not_found", "That transfer isn't in progress here. Start it again.");
    return JSON.parse(readFileSync(file, "utf8")) as TransferState;
  }

  private save(id: string, state: TransferState): void {
    writeFileSync(join(this.dir(id), "state.json"), JSON.stringify(state));
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse, url: URL, peer: PeerRecord): Promise<void> {
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const id = url.searchParams.get("id") ?? "";
    switch (`${req.method} ${url.pathname}`) {
      case "POST /bulk/key": {
        const meta = z
          .object({ id: z.string(), kind: z.string(), spaceId: z.string() })
          .parse(JSON.parse((await readAll(req)).toString("utf8")));
        this.handlers.accept(meta, peer);
        mkdirSync(this.dir(meta.id), { recursive: true });
        // A packaging failure can abort before /begin writes the transfer state.
        writeFileSync(join(this.dir(meta.id), "sender"), peer.id, { mode: 0o600 });
        const keyFile = join(this.dir(meta.id), "key.txt");
        if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString("base64"), { mode: 0o600 });
        return json(200, { transferKey: readFileSync(keyFile, "utf8") });
      }
      case "POST /bulk/begin": {
        const meta = beginBody.parse(JSON.parse((await readAll(req)).toString("utf8")));
        for (const f of meta.files) safePackagePath(f.path);
        this.handlers.accept(meta, peer);
        const root = join(this.dir(meta.id), "files");
        const keyFile = join(this.dir(meta.id), "key.txt");
        if (!existsSync(keyFile))
          throw new ApiError("invalid_input", "Ask for the transfer key before starting the transfer.");
        let state: TransferState;
        if (existsSync(join(this.dir(meta.id), "state.json"))) {
          state = this.state(meta.id);
          if (state.fromNode !== peer.id)
            throw new ApiError("forbidden", "That transfer belongs to another node.");
          // A resumed transfer may carry a file that changed (the database copy is made fresh each
          // time). Only changed files start over; the rest keep their progress.
          const before = new Map(state.meta.files.map((f) => [f.path, f]));
          const progress: Record<string, number> = {};
          for (const f of meta.files) {
            const old = before.get(f.path);
            const same = old !== undefined && old.sha256 === f.sha256 && old.size === f.size;
            if (!same) rmSync(join(root, safePackagePath(f.path)), { force: true });
            progress[f.path] = same ? (state.progress[f.path] ?? 0) : 0;
          }
          preallocate(root, meta.files, meta.dirs);
          state.meta = meta;
          state.progress = progress;
        } else {
          preallocate(root, meta.files, meta.dirs);
          state = {
            meta,
            fromNode: peer.id,
            transferKey: readFileSync(keyFile, "utf8"),
            progress: Object.fromEntries(meta.files.map((f) => [f.path, 0])),
          };
        }
        this.save(meta.id, state);
        return json(200, { progress: state.progress });
      }
      case "PUT /bulk/chunk": {
        const state = this.state(id);
        if (state.fromNode !== peer.id)
          throw new ApiError("forbidden", "That transfer belongs to another node.");
        const path = url.searchParams.get("path") ?? "";
        const offset = Number(url.searchParams.get("offset"));
        const next = Number(url.searchParams.get("next"));
        const entry = state.meta.files.find((f) => f.path === path);
        const body = await readAll(req);
        if (
          !entry ||
          !Number.isInteger(offset) ||
          offset < 0 ||
          offset + body.length > entry.size ||
          next < offset + body.length ||
          next > entry.size
        ) {
          throw new ApiError("invalid_input", "That chunk doesn't fit the file it is for.");
        }
        const fd = openSync(join(this.dir(id), "files", safePackagePath(path)), "r+");
        try {
          writeSync(fd, body, 0, body.length, offset);
        } finally {
          closeSync(fd);
        }
        state.progress[path] = Math.max(state.progress[path] ?? 0, next);
        this.save(id, state);
        res.writeHead(204);
        res.end();
        return;
      }
      case "POST /bulk/commit": {
        const state = this.state(id);
        if (state.fromNode !== peer.id)
          throw new ApiError("forbidden", "That transfer belongs to another node.");
        const bad: string[] = [];
        for (const f of state.meta.files) {
          const actual = await hashFile(join(this.dir(id), "files", safePackagePath(f.path)));
          if (actual !== f.sha256) {
            bad.push(f.path);
            state.progress[f.path] = 0;
          }
        }
        if (bad.length > 0) {
          this.save(id, state);
          return json(200, { ok: false, bad });
        }
        this.handlers.accept(state.meta, peer);
        await this.handlers.install({
          stagingDir: join(this.dir(id), "files"),
          spaceId: state.meta.spaceId,
          transferKey: Buffer.from(state.transferKey, "base64"),
          kind: state.meta.kind,
          from: peer,
        });
        rmSync(this.dir(id), { recursive: true, force: true });
        return json(200, { ok: true });
      }
      case "POST /bulk/abort": {
        const directory = this.dir(id);
        const sender = join(directory, "sender");
        const from = existsSync(sender) ? readFileSync(sender, "utf8") : this.state(id).fromNode;
        if (from === peer.id) rmSync(directory, { recursive: true, force: true });
        res.writeHead(204);
        res.end();
        return;
      }
      default:
        json(404, { error: "Not found." });
    }
  }
}

function readAll(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export interface SendOptions {
  links: NodeLinks;
  toNode: string;
  id: string;
  kind: string;
  spaceId: string;
  /** Called with bytes done and total, for progress. */
  onProgress?: (done: number, total: number) => void;
  chunkBytes?: number;
}

/**
 * Sends a package. Safe to call again after a failure: the receiver says where each file got to.
 * `prepare` builds the package once the receiver's transfer key is known.
 */
export async function sendPackage(
  opts: SendOptions,
  prepare: (transferKey: Buffer) => Promise<{ files: PackageFile[]; dirs: string[] }>,
): Promise<void> {
  const call = async (path: string, init: { method: string; body?: Buffer }) => {
    const r = await opts.links.fetchFrom(opts.toNode, {
      method: init.method,
      ...(path.startsWith("/bulk/commit?") ? { timeoutMs: 30 * 60_000 } : {}),
      path,
      ...(init.body ? { body: init.body, headers: { "content-type": "application/octet-stream" } } : {}),
    });
    if (r.status >= 400) {
      const msg = (JSON.parse(r.body.toString("utf8") || "{}") as { error?: string }).error;
      throw new ApiError(
        r.status === 404 ? "not_found" : r.status === 403 ? "forbidden" : "unavailable",
        msg ?? `The other node refused the transfer (HTTP ${r.status}).`,
      );
    }
    return r;
  };

  // The receiver's key comes first: the package's database copy holds the space's secrets
  // encrypted under it, so it can only be built afterwards.
  const keyAnswer = await call("/bulk/key", {
    method: "POST",
    body: Buffer.from(JSON.stringify({ id: opts.id, kind: opts.kind, spaceId: opts.spaceId })),
  });
  const key = Buffer.from(
    (JSON.parse(keyAnswer.body.toString("utf8")) as { transferKey: string }).transferKey,
    "base64",
  );
  const built = await prepare(key);
  let files = built.files;
  const begun = await call("/bulk/begin", {
    method: "POST",
    body: Buffer.from(
      JSON.stringify({ id: opts.id, kind: opts.kind, spaceId: opts.spaceId, files, dirs: built.dirs }),
    ),
  });
  let progress = (JSON.parse(begun.body.toString("utf8")) as { progress: Record<string, number> }).progress;

  const total = files.reduce((n, f) => n + f.size, 0);
  let done = 0;
  const chunk = opts.chunkBytes ?? CHUNK_BYTES;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    opts.onProgress?.(done, total);
    for (const f of files) {
      let offset = progress[f.path] ?? 0;
      done += offset;
      while (offset < f.size) {
        const length = Math.min(chunk, f.size - offset);
        const bytes = readRange(f.source, offset, length);
        // An all-zero chunk is a hole in a sparse disk: the receiver's file is already zeros there.
        if (!bytes.some((b) => b !== 0)) {
          offset += length;
          done += length;
          continue;
        }
        await call(
          `/bulk/chunk?id=${encodeURIComponent(opts.id)}&path=${encodeURIComponent(f.path)}&offset=${offset}&next=${offset + length}`,
          { method: "PUT", body: bytes },
        );
        offset += length;
        done += length;
        opts.onProgress?.(done, total);
      }
    }
    // Resumed files and trailing sparse ranges can finish without a final PUT.
    opts.onProgress?.(done, total);
    const verdict = JSON.parse(
      (await call(`/bulk/commit?id=${encodeURIComponent(opts.id)}`, { method: "POST" })).body.toString(
        "utf8",
      ),
    ) as {
      ok: boolean;
      bad?: string[];
    };
    if (verdict.ok) return;
    // Send what failed its hash again, once.
    const bad = new Set(verdict.bad ?? []);
    files = files.filter((f) => bad.has(f.path));
    progress = {};
    done = total - files.reduce((sum, file) => sum + file.size, 0);
  }
  throw new ApiError(
    "internal",
    "The files didn't match their checksums after a second try. Nothing was changed; check the disk and network and try the move again.",
  );
}
