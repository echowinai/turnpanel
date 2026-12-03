import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { getRequestListener } from "@hono/node-server";
import type { Principal } from "@turnpanel/api";
import type { Hono } from "hono";
import { WebSocketServer } from "ws";
import type { TlsProvider } from "../reaching/tls.js";
import type { StreamServer } from "../stream/server.js";
import type { AppEnv, Authenticator } from "./app.js";
import { type Listener, requestOrigin } from "./origin.js";

export interface ListenOptions {
  app: Hono<AppEnv>;
  auth: Authenticator;
  stream: StreamServer;
  trustedProxies: () => readonly string[];
  /** host:port for the direct listener; undefined for none (`direct_listener = false`, reaching.md section 1). */
  direct: string | undefined;
  /** A Unix socket path, or host:port on Windows, for the proxy listener. */
  proxy?: string;
  /** When provided, only this public hostname is accepted on the proxy listener. */
  proxyHostname?: () => string | null;
  /** Octal permissions for the proxy listener's socket (`proxy_socket_mode`), so a front web server can reach it. */
  proxyMode?: string;
  /** When set and not "off", the direct listener serves HTTPS with the provider's current certificate. */
  tls?: TlsProvider;
  /** A plain HTTP listener for ACME HTTP-01 challenges that redirects everything else to HTTPS. */
  /** Called first for every WebSocket upgrade; true means it took the connection (previews, vm-networking.md §5). */
  upgrade?: (req: IncomingMessage, socket: Duplex, head: Buffer, listener: Listener) => boolean;
  challenge?: { listen: string; answer(path: string): string | undefined };
}

export interface Listening {
  /** Where the direct listener bound, or undefined when there is none. */
  direct: { host: string; port: number } | undefined;
  readonly secure: boolean;
  /**
   * Serves the direct listener with another certificate provider (or plain HTTP) from now on, on the same port,
   * and starts or stops the challenge listener. Connections already open finish as they were, so the call that
   * asked for the change still gets its answer.
   */
  retls(tls: TlsProvider | undefined, challenge?: ListenOptions["challenge"]): Promise<void>;
  close(): Promise<void>;
}

function headersOf(req: IncomingMessage): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) h.append(k, x);
    else if (v !== undefined) h.set(k, v);
  }
  return h;
}

function acceptsHost(listener: Listener, opts: ListenOptions, req: IncomingMessage): boolean {
  if (listener !== "proxy" || !opts.proxyHostname) return true;
  const expected = opts.proxyHostname()?.toLowerCase();
  const forwarded = req.headers["x-forwarded-host"];
  const host = (forwarded ?? req.headers.host)?.toString().toLowerCase();
  return !!expected && (host === expected || host === `${expected}:443`);
}

function serverFor(listener: Listener, opts: ListenOptions, tls?: TlsProvider): Server {
  const fetch = getRequestListener((request, env) =>
    opts.app.fetch(request, { listener, remoteAddress: env.incoming.socket.remoteAddress }),
  );
  const handle: RequestListener = (req, res) => {
    if (acceptsHost(listener, opts, req)) {
      void fetch(req, res);
      return;
    }
    res.writeHead(421).end();
  };
  const server: Server = tls
    ? (createHttpsServer(
        {
          // The provider's current certificate on every handshake, so renewals apply without a restart.
          SNICallback: (_name, cb) => {
            const ctx = tls.secureContext();
            if (ctx) cb(null, ctx);
            else
              cb(new Error("No certificate yet: HTTPS is still being set up. See Settings, Remote access."));
          },
        },
        handle,
      ) as unknown as Server)
    : createServer(handle);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!acceptsHost(listener, opts, req)) {
      socket.end("HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (opts.upgrade?.(req, socket, head, listener)) return;
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/api/v1/stream") {
      socket.destroy();
      return;
    }
    const headers = headersOf(req);
    const { origin, ip } = requestOrigin(listener, req.socket.remoteAddress, headers, opts.trustedProxies());
    void opts.auth
      .authenticate(headers, { origin, ip, userAgent: headers.get("user-agent") ?? undefined })
      .then((principal: Principal | null) => {
        if (!principal) {
          socket.end(
            'HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\n\r\n{"code":"unauthenticated","message":"Sign in first."}',
          );
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          const conn = opts.stream.connect(
            {
              send: (d) => ws.send(d),
              sendBinary: (d) => ws.send(d, { binary: true }),
              bufferedAmount: () => ws.bufferedAmount,
              close: (c, r) => ws.close(c, r),
            },
            principal,
          );
          ws.on("message", (data, isBinary) =>
            conn.handle(isBinary ? new Uint8Array(data as Buffer) : data.toString()),
          );
          ws.on("close", () => opts.stream.disconnect(conn));
        });
      })
      .catch(() => socket.destroy());
  });
  return server;
}

function parseHostPort(value: string): { host: string; port: number } {
  const i = value.lastIndexOf(":");
  return { host: value.slice(0, i).replace(/^\[|\]$/g, ""), port: Number(value.slice(i + 1)) };
}

const listenOn = (server: Server, target: { host: string; port: number } | string) =>
  new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (typeof target === "string") server.listen(target, resolve);
    else server.listen(target.port, target.host, resolve);
  });

/** Starts the direct and proxy listeners (reaching.md §1). The internal listener belongs to the space runtime. */
export async function listen(opts: ListenOptions): Promise<Listening> {
  const servers: Server[] = [];
  // A provider whose HTTPS is served by a web server in front (`direct: false`, Caddy) leaves this one plain.
  const serving = (p: TlsProvider | undefined) =>
    p && p.mode !== "off" && p.direct !== false ? p : undefined;
  let tls = serving(opts.tls);
  let direct: Server | undefined;
  let bound: { host: string; port: number } | undefined;
  if (opts.direct !== undefined) {
    direct = serverFor("direct", opts, tls);
    await listenOn(direct, parseHostPort(opts.direct));
    servers.push(direct);
    const address = direct.address();
    bound =
      typeof address === "object" && address
        ? { host: address.address, port: address.port }
        : parseHostPort(opts.direct);
  }

  if (opts.proxy) {
    const proxy = serverFor("proxy", opts);
    const isSocketPath = !/^[^/\\]+:\d+$/.test(opts.proxy);
    // A stale socket from a previous run would make listen fail.
    if (isSocketPath && existsSync(opts.proxy)) unlinkSync(opts.proxy);
    await listenOn(proxy, isSocketPath ? opts.proxy : parseHostPort(opts.proxy));
    if (isSocketPath && opts.proxyMode) chmodSync(opts.proxy, Number.parseInt(opts.proxyMode, 8));
    servers.push(proxy);
  }

  let plainServer: Server | undefined;
  const startChallenge = async (challenge: NonNullable<ListenOptions["challenge"]>): Promise<void> => {
    const plain = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const body = path.startsWith("/.well-known/acme-challenge/") ? challenge.answer(path) : undefined;
      if (body !== undefined) {
        res.writeHead(200, { "content-type": "text/plain" }).end(body);
        return;
      }
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      res
        .writeHead(301, {
          location: `https://${host}${!bound || bound.port === 443 ? "" : `:${bound.port}`}${req.url ?? "/"}`,
        })
        .end();
    });
    try {
      await listenOn(plain, parseHostPort(challenge.listen));
      servers.push(plain);
      plainServer = plain;
    } catch (err) {
      // Port 80 often needs privileges; DNS-01 or a reverse proxy are the alternatives.
      console.warn(
        `TurnPanel couldn't listen on ${challenge.listen} for certificate challenges: ${(err as Error).message}`,
      );
    }
  };
  if (opts.challenge) await startChallenge(opts.challenge);

  const release = (server: Server) => {
    servers.splice(servers.indexOf(server), 1);
    server.close();
    server.closeIdleConnections();
    // Keep-alive connections still open (the one carrying the call that changed this) end shortly after.
    setTimeout(() => server.closeAllConnections(), 5000).unref();
  };

  return {
    direct: bound,
    get secure() {
      return Boolean(tls);
    },
    async retls(next, challenge) {
      tls = serving(next);
      if (direct && bound) {
        release(direct);
        direct = serverFor("direct", { ...opts, ...(next ? { tls: next } : {}) }, tls);
        await listenOn(direct, bound);
        servers.push(direct);
      }
      if (plainServer) {
        release(plainServer);
        plainServer = undefined;
      }
      if (challenge) await startChallenge(challenge);
    },
    close: async () => {
      // Idle keep-alive connections go now; anything still open after a second (a stalled client, a stream
      // nobody closed) is cut so a stop never waits on a client.
      await Promise.all(
        servers.map(
          (s) =>
            new Promise<void>((r) => {
              s.close(() => r());
              s.closeIdleConnections();
              setTimeout(() => s.closeAllConnections(), 1000).unref();
            }),
        ),
      );
    },
  };
}

/**
 * Serves the app on a loopback port as the `internal` listener: the address `turnpanel.internal` reaches from a
 * VM, and for the Super Space the address its host processes call. It accepts job, run and service tokens
 * (reaching.md §1) and has no stream or upgrade routes of its own.
 */
export async function listenInternal(
  app: Hono<AppEnv>,
  target: { host: string; port: number },
): Promise<{ port: number; close(): Promise<void> }> {
  const handle = getRequestListener((request, env) =>
    app.fetch(request, { listener: "internal", remoteAddress: env.incoming.socket.remoteAddress }),
  );
  const server = createServer(handle);
  server.on("upgrade", (_req, socket) => socket.destroy());
  await listenOn(server, target);
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : target.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
