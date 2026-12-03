import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import {
  ADMIN_KEY_HEADER,
  type AdminLine,
  type AdminRequest,
  adminKeyPath,
  adminSocketPath,
} from "@turnpanel/api/admin";

/**
 * The local admin socket (docs/specs/cli.md section 3). It serves host commands only, to the person who
 * owns the service on this machine: a Unix socket in `<data>/node/admin.sock` with mode 0600 (a named
 * pipe on Windows). Three things keep anyone else out. The folder holding it is 0700. Every request
 * checks the socket file is still 0600 and owned by the service account, so a loosened mode refuses
 * commands instead of opening them. And every request must carry the admin key from `admin.key`, a 0600
 * file next to it, so reaching the socket alone is not enough.
 */

export interface AdminIo {
  out(text: string): void;
  err(text: string): void;
  /** Aborts when the client goes away, for commands that follow something. */
  signal: AbortSignal;
}

/** Runs one command and returns its exit code. A thrown error is printed and exits 1. */
export type AdminHandler = (args: string[], io: AdminIo) => Promise<number>;

export interface AdminServerOptions {
  dataDir: string;
  commands: ReadonlyMap<string, AdminHandler>;
  platform?: NodeJS.Platform;
  version: string;
  log?: (line: string) => void;
}

/** Longest a Unix socket path may be (macOS 104, Linux 108, including the terminator). */
const MAX_SOCKET_PATH = 100;

export class AdminServer {
  private server: Server | undefined;
  private key = "";
  private readonly path: string;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly opts: AdminServerOptions) {
    this.platform = opts.platform ?? process.platform;
    this.path = adminSocketPath(opts.dataDir, this.platform);
  }

  get socketPath(): string {
    return this.path;
  }

  async start(): Promise<void> {
    const posix = this.platform !== "win32";
    if (posix && this.path.length > MAX_SOCKET_PATH) {
      throw new Error(
        `The data folder's path makes the admin socket's path too long for this system (${this.path.length} characters, at most ${MAX_SOCKET_PATH}). Use a shorter data folder.`,
      );
    }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // The key lives in the data folder; on Windows the endpoint is a named pipe, so nothing above made its folder.
    const keyPath = adminKeyPath(this.opts.dataDir);
    mkdirSync(dirname(keyPath), { recursive: true, mode: 0o700 });
    this.key = ensureKey(keyPath);
    if (posix && existsSync(this.path)) {
      // A socket left by a crashed server is removed; one that answers belongs to a server running on this data folder.
      if (await answers(this.path)) {
        throw new Error(
          `Another TurnPanel server is already running on this data folder (${this.path} answers). Stop it first.`,
        );
      }
      unlinkSync(this.path);
    }
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.path, resolve);
    });
    if (posix) chmodSync(this.path, 0o600);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (this.platform !== "win32" && existsSync(this.path)) {
      try {
        unlinkSync(this.path);
      } catch {
        // Already gone.
      }
    }
  }

  /** Why a request must be refused, or undefined when it may go on. */
  private refusal(req: IncomingMessage): { status: number; message: string } | undefined {
    if (this.platform !== "win32") {
      try {
        const info = statSync(this.path);
        if ((info.mode & 0o077) !== 0) {
          return {
            status: 403,
            message: `The admin socket ${this.path} can be reached by other users, so TurnPanel refuses commands on it. Run: chmod 600 ${this.path}`,
          };
        }
        if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
          return {
            status: 403,
            message: "The admin socket isn't owned by the account TurnPanel runs as, so it refuses commands.",
          };
        }
      } catch {
        return { status: 403, message: "The admin socket is gone. Restart TurnPanel." };
      }
    }
    const given = Buffer.from(String(req.headers[ADMIN_KEY_HEADER] ?? ""));
    const want = Buffer.from(this.key);
    if (given.length !== want.length || !timingSafeEqual(given, want)) {
      return {
        status: 401,
        message: "This command needs the admin key, which only the account that runs TurnPanel can read.",
      };
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const refused = this.refusal(req);
    if (refused) return reply(refused.status, { message: refused.message });

    if (req.method === "GET" && req.url === "/admin/ping") {
      return reply(200, { ok: true, version: this.opts.version });
    }
    if (req.method !== "POST" || req.url !== "/admin/run") {
      return reply(404, { message: "There is no such admin route." });
    }
    let request: AdminRequest;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > 1_000_000) return reply(413, { message: "That request is too large." });
        chunks.push(chunk as Buffer);
      }
      request = JSON.parse(Buffer.concat(chunks).toString("utf8")) as AdminRequest;
      if (typeof request.command !== "string" || !Array.isArray(request.args)) throw new Error("shape");
    } catch {
      return reply(400, { message: "Send { command, args } as JSON." });
    }
    const handler = this.opts.commands.get(request.command);
    if (!handler) return reply(404, { message: `The server has no host command "${request.command}".` });

    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const send = (line: AdminLine): void => {
      if (!res.writableEnded) res.write(`${JSON.stringify(line)}\n`);
    };
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    let code = 0;
    try {
      code = await handler(request.args.map(String), {
        out: (text) => send({ type: "out", text }),
        err: (text) => send({ type: "err", text }),
        signal: abort.signal,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      send({ type: "err", text: `${message}\n` });
      code = 1;
    }
    send({ type: "exit", code });
    res.end();
  }
}

function ensureKey(path: string): string {
  if (existsSync(path)) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows has no modes.
    }
    const existing = readFileSync(path, "utf8").trim();
    // An empty or damaged file would let an empty header through, so it is replaced.
    if (existing.length >= 32) return existing;
  }
  const key = randomBytes(32).toString("hex");
  writeFileSync(path, `${key}\n`, { mode: 0o600 });
  return key;
}

function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}
