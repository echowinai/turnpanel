import { lookup } from "node:dns/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { BlockList, createServer, isIP, connect as netConnect, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import type { AuditRecordInput, NetworkPolicy } from "@turnpanel/api";
import type { ProxyBinding } from "../secrets/delivery.js";
import { isSpecialAddress } from "../web/addresses.js";
import { caDirectory, SpaceCa } from "./ca.js";
import { type Clock, ConnectionLog, type ConnectionRecord, systemClock } from "./log.js";
import { decide, matchesAny } from "./policy.js";
import { httpDestination, parseClientHello, parseHttpHead, splitHostPort } from "./sniff.js";

export interface EgressOptions {
  /** The server's data folder: each space's CA lives in `spaces/<id>/ca` and its proxy port in `spaces/<id>/egress-port`. */
  dataDir: string;
  policy(spaceId: string): NetworkPolicy;
  airGapped(): boolean;
  /** Hosts an admin made reachable in air-gapped mode, such as a company Git server or a package mirror. */
  internalAllow?(): readonly string[];
  /** Specific private addresses or CIDR ranges an admin allowed. Everything else private is refused. */
  allowedAddresses?(): readonly string[];
  audit: { record(input: AuditRecordInput): unknown };
  /** Spaces whose proxy listens as soon as `start()` runs. Others are opened with `ensureSpace`. */
  spaceIds?(): readonly string[];
  resolve?(host: string): Promise<string[]>;
  clock?: Clock;
  /** Extra TLS options for connections to the real hosts, such as an enterprise root CA. */
  upstreamTls?: tls.ConnectionOptions;
  maxConnectionsPerSpace?: number;
  idleTimeoutMs?: number;
}

interface SpaceState {
  server?: Server;
  port?: number;
  ca?: Promise<SpaceCa>;
  active: Set<Socket>;
}

interface MitmContext {
  spaceId: string;
  host: string;
  port: number;
  addresses: string[];
  conn: Conn;
}

/** What one client connection turned out to be, filled in as it goes and written to the log when it closes. */
interface Conn {
  socket: Socket;
  host: string;
  port: number;
  outcome: "allowed" | "blocked";
  reason?: string;
}

const PLACEHOLDER = /tp_ph_[0-9a-f]{40}/g;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding"]);
const HARD_REFUSED = new BlockList();
HARD_REFUSED.addSubnet("127.0.0.0", 8, "ipv4");
HARD_REFUSED.addSubnet("169.254.0.0", 16, "ipv4");

const EXPLANATION: Record<string, string> = {
  policy_offline: "this space is offline",
  air_gapped: "this organization is air-gapped and the host is not on the admin's internal allow list",
  not_on_allow_list: "the host is not on this space's allow list",
  port_not_allowed: "the port is not allowed by this space's network policy",
  private_address:
    "the host resolves to a private or special address, which spaces cannot reach unless an admin allows it",
  no_server_name: "the TLS connection named no host, so the policy could not be checked",
  sni_mismatch: "the TLS server name differs from the host the program asked for",
  placeholder_blocked: "a secret placeholder was sent to a host that secret is not bound to",
  too_many_connections: "this space has too many open connections",
  bad_request: "the request could not be understood",
};

const pipeBoth = (a: Socket | Duplex, b: Socket | Duplex) => {
  a.pipe(b);
  b.pipe(a);
  const end = () => {
    a.destroy();
    b.destroy();
  };
  a.once("close", end);
  b.once("close", end);
  a.on("error", () => end());
  b.on("error", () => end());
};

/** Lets a TLS server read from a socket whose first bytes were already consumed while sniffing. */
class Bridge extends Duplex {
  constructor(
    private readonly raw: Socket,
    first: Buffer,
  ) {
    super();
    this.push(first);
    raw.on("data", (d) => {
      if (!this.push(d)) raw.pause();
    });
    raw.on("end", () => this.push(null));
    raw.on("close", () => this.destroy());
    raw.on("error", (e) => this.destroy(e));
    raw.resume();
  }
  override _read(): void {
    this.raw.resume();
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.raw.write(chunk, cb);
  }
  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    this.raw.destroy();
    cb(err);
  }
}

/**
 * The egress proxy (vm-networking.md §3 and §4): one per node, one listening port per space so the
 * source identifies the space. Takes the VM's transparent TCP 80 and 443 and explicit HTTP proxy
 * traffic, checks the space's network policy and the destination's address, tunnels TLS without
 * reading it, and terminates TLS only for hosts that have a proxied secret.
 */
export class EgressProxy {
  private readonly spaces = new Map<string, SpaceState>();
  private readonly bindings = new Map<string, Map<string, ProxyBinding[]>>(); // space -> job -> bindings
  private readonly jobSpace = new Map<string, string>();
  private readonly mitmContexts = new WeakMap<Duplex, MitmContext>();
  private readonly mitm: http.Server;
  private readonly log: ConnectionLog;
  private readonly clock: Clock;

  constructor(private readonly opts: EgressOptions) {
    this.clock = opts.clock ?? systemClock;
    this.log = new ConnectionLog(opts.audit, this.clock);
    this.mitm = http.createServer((req, res) => void this.onMitmRequest(req, res));
    this.mitm.on("upgrade", (req, socket, head) => void this.onMitmUpgrade(req, socket as Duplex, head));
    this.mitm.on("clientError", (_e, socket) => socket.destroy());
  }

  async start(): Promise<void> {
    this.log.start();
    for (const id of this.opts.spaceIds?.() ?? []) await this.ensureSpace(id);
  }

  async stop(): Promise<void> {
    this.log.end();
    for (const id of this.spaces.keys()) await this.closeSpace(id);
  }

  async closeSpace(spaceId: string): Promise<void> {
    const state = this.spaces.get(spaceId);
    if (!state) return;
    for (const socket of state.active) socket.destroy();
    const server = state.server;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    this.spaces.delete(spaceId);
  }

  /**
   * Ends every open connection, so a change of the network rules (air-gapped mode) reaches connections that
   * are already open: each client reconnects and is decided afresh.
   */
  dropConnections(): void {
    for (const s of this.spaces.values()) for (const c of s.active) c.destroy();
  }

  /** The port the space's guest sends its web traffic to, or undefined until `ensureSpace` has run. */
  portFor(spaceId: string): number | undefined {
    return this.spaces.get(spaceId)?.port;
  }

  /**
   * Opens the space's listening port and CA. Await it before the space's VM starts: the VM's
   * firewall rules carry the port (`TP_GUEST_EGRESS_PORT`). The port is kept in the space's folder
   * and reused after a server restart, because a VM that kept running still has it in its rules.
   */
  async ensureSpace(spaceId: string): Promise<number> {
    const existing = this.spaces.get(spaceId);
    if (existing?.port) return existing.port;
    const state: SpaceState = existing ?? { active: new Set() };
    this.spaces.set(spaceId, state);
    state.ca ??= SpaceCa.open(caDirectory(this.opts.dataDir, spaceId), spaceId, this.clock.now);
    await state.ca;

    const portFile = join(this.opts.dataDir, "spaces", spaceId, "egress-port");
    const saved = existsSync(portFile) ? Number(readFileSync(portFile, "utf8").trim()) : 0;
    const server = createServer((socket) => void this.onConnection(spaceId, state, socket));
    const listenOn = (port: number) =>
      new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    try {
      await listenOn(saved || 0);
    } catch {
      await listenOn(0); // the old port is taken: a running VM must be restarted to learn the new one
    }
    state.server = server;
    state.port = (server.address() as { port: number }).port;
    mkdirSync(join(this.opts.dataDir, "spaces", spaceId), { recursive: true });
    writeFileSync(portFile, `${state.port}\n`);
    return state.port;
  }

  /** The space's CA certificate in PEM, for the guest to trust. The private key never leaves the host. */
  async caCertificate(spaceId: string): Promise<string> {
    const state = this.spaces.get(spaceId) ?? { active: new Set<Socket>() };
    this.spaces.set(spaceId, state);
    state.ca ??= SpaceCa.open(caDirectory(this.opts.dataDir, spaceId), spaceId, this.clock.now);
    return (await state.ca).certificatePem;
  }

  /**
   * Binds a job's proxied secrets (`SecretDelivery.deliver(...).proxy`) until `clearBindings`.
   * The proxy sees only the space, not the job, so when two jobs bind different values to the
   * same header on the same host, the one set last applies. Placeholders are per secret and so
   * never ambiguous.
   */
  setBindings(spaceId: string, jobId: string, bindings: readonly ProxyBinding[]): void {
    this.clearBindings(jobId);
    const jobs = this.bindings.get(spaceId) ?? new Map<string, ProxyBinding[]>();
    this.bindings.set(spaceId, jobs);
    jobs.set(jobId, [...bindings]);
    this.jobSpace.set(jobId, spaceId);
  }

  clearBindings(jobId: string): void {
    const spaceId = this.jobSpace.get(jobId);
    if (spaceId) this.bindings.get(spaceId)?.delete(jobId);
    this.jobSpace.delete(jobId);
  }

  private allBindings(spaceId: string): ProxyBinding[] {
    return [...(this.bindings.get(spaceId)?.values() ?? [])].flat();
  }

  private isBound(spaceId: string, host: string): boolean {
    return this.allBindings(spaceId).some((b) => matchesAny(b.hosts, host));
  }

  // ---------------------------------------------------------------------------------------------
  // Connections

  private async onConnection(spaceId: string, state: SpaceState, socket: Socket): Promise<void> {
    const conn: Conn = { socket, host: "", port: 0, outcome: "allowed" };
    state.active.add(socket);
    socket.on("error", () => {});
    socket.setTimeout(this.opts.idleTimeoutMs ?? 600_000, () => socket.destroy());
    socket.once("close", () => {
      state.active.delete(socket);
      const record: ConnectionRecord = {
        time: new Date(this.clock.now()).toISOString(),
        host: conn.host || "(unknown)",
        port: conn.port,
        bytesOut: socket.bytesRead,
        bytesIn: socket.bytesWritten,
        outcome: conn.outcome,
        ...(conn.reason ? { reason: conn.reason } : {}),
      };
      this.log.add(spaceId, record);
    });
    if (state.active.size > (this.opts.maxConnectionsPerSpace ?? 512)) {
      conn.outcome = "blocked";
      conn.reason = "too_many_connections";
      socket.destroy();
      return;
    }
    try {
      await this.serve(spaceId, conn);
    } catch {
      socket.destroy();
    }
  }

  private async serve(spaceId: string, conn: Conn): Promise<void> {
    const first = await readFirst(conn.socket);
    if (!first) return void conn.socket.destroy();
    const { buf } = first;

    if (first.kind === "tls") {
      const name = first.serverName;
      if (!name) return this.refuse(conn, "no_server_name");
      conn.host = name;
      conn.port = 443;
      return this.tunnelOrMitm(spaceId, conn, name, 443, buf);
    }
    if (first.kind === "http") {
      const head = first.head;
      if (head.method === "CONNECT") return this.connect(spaceId, conn, head.target);
      const dest = httpDestination(head);
      if (!dest) return this.refuse(conn, "bad_request");
      // Transparent traffic arrives on port 80 whatever the Host header says; only an
      // absolute-form target (an explicit HTTP proxy request) names its own port.
      const port = /^https?:\/\//i.test(head.target) ? dest.port : 80;
      conn.host = dest.host;
      conn.port = port;
      if (!this.checkPolicy(spaceId, conn)) return this.refuse(conn, conn.reason ?? "policy_offline");
      // Plain HTTP is never rewritten, so a placeholder here would only leak: block it.
      const text = buf.toString("latin1", 0, head.headBytes);
      const found = text.match(PLACEHOLDER);
      if (found) {
        this.placeholderBlocked(spaceId, dest.host, found);
        return this.refuse(conn, "placeholder_blocked");
      }
      const addresses = await this.destination(conn);
      if (!addresses) return;
      const upstream = await this.dial(addresses, port, conn);
      if (!upstream) return;
      upstream.write(buf);
      pipeBoth(conn.socket, upstream);
      return;
    }
    // Neither TLS nor HTTP: nothing says where it goes.
    conn.reason = "bad_request";
    conn.outcome = "blocked";
    conn.socket.destroy();
  }

  private async connect(spaceId: string, conn: Conn, target: string): Promise<void> {
    const dest = splitHostPort(target, 443);
    if (!dest) return this.refuse(conn, "bad_request");
    conn.host = dest.host;
    conn.port = dest.port;
    if (!this.checkPolicy(spaceId, conn)) return this.refuse(conn, conn.reason ?? "policy_offline");
    const addresses = await this.destination(conn);
    if (!addresses) return;
    const bound = this.isBound(spaceId, dest.host);
    // Connect before saying 200, so a host that cannot be reached is an error the client can read.
    const upstream = bound ? undefined : await this.dial(addresses, dest.port, conn);
    if (!bound && !upstream) return;
    conn.socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const first = await readFirst(conn.socket);
    if (!first) {
      upstream?.destroy();
      return void conn.socket.destroy();
    }
    if (first.kind === "tls" && first.serverName && first.serverName !== dest.host) {
      upstream?.destroy();
      return this.refuse(conn, "sni_mismatch", false);
    }
    if (bound && first.kind === "tls")
      return this.mitmTls(spaceId, conn, dest.host, dest.port, addresses, first.buf);
    const out = upstream ?? (await this.dial(addresses, dest.port, conn));
    if (!out) return;
    out.write(first.buf);
    pipeBoth(conn.socket, out);
  }

  private async tunnelOrMitm(
    spaceId: string,
    conn: Conn,
    host: string,
    port: number,
    buf: Buffer,
  ): Promise<void> {
    if (!this.checkPolicy(spaceId, conn)) return this.refuse(conn, conn.reason ?? "policy_offline");
    const addresses = await this.destination(conn);
    if (!addresses) return;
    if (this.isBound(spaceId, host)) return this.mitmTls(spaceId, conn, host, port, addresses, buf);
    const upstream = await this.dial(addresses, port, conn);
    if (!upstream) return;
    upstream.write(buf);
    pipeBoth(conn.socket, upstream);
  }

  private checkPolicy(spaceId: string, conn: Conn): boolean {
    const d = decide({
      policy: this.opts.policy(spaceId),
      airGapped: this.opts.airGapped(),
      internalAllow: this.opts.internalAllow?.() ?? [],
      host: conn.host,
      port: conn.port,
    });
    if (d.allowed) return true;
    conn.reason = d.reason;
    return false;
  }

  /** Resolves the host and refuses private and special addresses unless an admin allowed them. */
  private async destination(conn: Conn): Promise<string[] | undefined> {
    let addresses: string[];
    try {
      addresses = isIP(conn.host) ? [conn.host] : await (this.opts.resolve ?? resolveAll)(conn.host);
    } catch {
      addresses = [];
    }
    if (addresses.length === 0) {
      conn.reason = "dns_failed";
      this.respondError(conn, 502, `TurnPanel could not find the host ${conn.host}.`);
      return undefined;
    }
    const allowed = this.adminAddressList();
    const internalHost = this.opts.airGapped() && matchesAny(this.opts.internalAllow?.() ?? [], conn.host);
    for (const a of addresses) {
      if (!isSpecialAddress(a) || allowed.check(a, isIP(a) === 6 ? "ipv6" : "ipv4")) continue;
      if (internalHost && !HARD_REFUSED.check(a, "ipv4")) continue;
      this.refuse(conn, "private_address");
      return undefined;
    }
    return addresses;
  }

  private adminAddressList(): BlockList {
    const list = new BlockList();
    for (const entry of this.opts.allowedAddresses?.() ?? []) {
      const [addr, prefix] = entry.split("/");
      if (!addr || !isIP(addr)) continue;
      const family = isIP(addr) === 6 ? "ipv6" : "ipv4";
      if (prefix) list.addSubnet(addr, Number(prefix), family);
      else list.addAddress(addr, family);
    }
    return list;
  }

  private async dial(addresses: string[], port: number, conn: Conn): Promise<Socket | undefined> {
    for (const address of addresses) {
      const s = await new Promise<Socket | undefined>((resolve) => {
        const c = netConnect({ host: address, port, timeout: 10_000 });
        c.once("connect", () => {
          c.setTimeout(0);
          resolve(c);
        });
        c.once("timeout", () => {
          c.destroy();
          resolve(undefined);
        });
        c.once("error", () => resolve(undefined));
      });
      if (s) {
        s.on("error", () => {});
        return s;
      }
    }
    conn.reason = "connect_failed";
    this.respondError(conn, 502, `TurnPanel could not connect to ${conn.host}:${port}.`);
    return undefined;
  }

  /** Blocks the connection and says why where the client can read it. */
  private refuse(conn: Conn, reason: string, canReply = true): void {
    conn.outcome = "blocked";
    conn.reason = reason;
    if (canReply)
      this.respondError(
        conn,
        403,
        `TurnPanel blocked ${conn.host}:${conn.port}: ${EXPLANATION[reason] ?? reason}.`,
      );
    else conn.socket.destroy();
  }

  private respondError(conn: Conn, status: number, message: string): void {
    const s = conn.socket;
    if (s.destroyed) return;
    // A TLS client would read this as garbage, but it is still closed at once; plain clients see the reason.
    s.end(
      `HTTP/1.1 ${status} ${status === 403 ? "Forbidden" : "Bad Gateway"}\r\ncontent-type: text/plain\r\nconnection: close\r\ncontent-length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
    );
  }

  private placeholderBlocked(spaceId: string, host: string, placeholders: string[]): void {
    const all = this.allBindings(spaceId);
    for (const ph of new Set(placeholders)) {
      const b = all.find((x) => x.placeholder === ph);
      this.opts.audit.record({
        actor: { type: "system", id: "egress-proxy" },
        action: "secret.placeholder_blocked",
        outcome: "denied",
        target: { type: "secret", ...(b ? { id: b.secretId, name: b.name } : {}), space: spaceId },
        context: { space: spaceId },
        details: { host },
      });
    }
  }

  // ---------------------------------------------------------------------------------------------
  // TLS termination for hosts with a proxied secret

  private async mitmTls(
    spaceId: string,
    conn: Conn,
    host: string,
    port: number,
    addresses: string[],
    buf: Buffer,
  ): Promise<void> {
    const state = this.spaces.get(spaceId);
    if (!state) return void conn.socket.destroy();
    state.ca ??= SpaceCa.open(caDirectory(this.opts.dataDir, spaceId), spaceId, this.clock.now);
    const context = await (await state.ca).leaf(host);
    const wrapped = new tls.TLSSocket(new Bridge(conn.socket, buf), {
      isServer: true,
      secureContext: context,
      ALPNProtocols: ["http/1.1"],
    });
    wrapped.on("error", () => {
      conn.reason ??= "tls_client_rejected"; // for example a program that pins certificates
    });
    this.mitmContexts.set(wrapped, { spaceId, host, port, addresses, conn });
    this.mitm.emit("connection", wrapped);
  }

  /** Placeholders become values, header bindings are set, and a placeholder meant for another host is refused. */
  private rewrite(
    ctx: MitmContext,
    rawHeaders: string[],
    url: string,
  ): { headers: [string, string][]; blocked: string[] } {
    const all = this.allBindings(ctx.spaceId);
    const blocked: string[] = [];
    const swap = (text: string, replace: boolean) =>
      text.replace(PLACEHOLDER, (ph) => {
        const b = all.find((x) => x.placeholder === ph);
        if (b && matchesAny(b.hosts, ctx.host)) return replace ? b.value : ph;
        blocked.push(ph);
        return ph;
      });
    swap(url, false);
    let headers: [string, string][] = [];
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const name = rawHeaders[i] as string;
      if (HOP_BY_HOP.has(name.toLowerCase())) continue;
      headers.push([name, swap(rawHeaders[i + 1] as string, true)]);
    }
    for (const b of all) {
      if (!b.header || !matchesAny(b.hosts, ctx.host)) continue;
      const value = b.header.template.replace("{value}", () => b.value);
      if (/[\r\n]/.test(value) || /[\r\n:\s]/.test(b.header.name)) continue;
      const lower = b.header.name.toLowerCase();
      headers = headers.filter(([k]) => k.toLowerCase() !== lower);
      headers.push([b.header.name, value]);
    }
    return { headers, blocked };
  }

  private async onMitmRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ctx = this.mitmContexts.get(req.socket);
    if (!ctx) return void res.destroy();
    const { headers, blocked } = this.rewrite(ctx, req.rawHeaders, req.url ?? "/");
    if (blocked.length > 0) {
      this.placeholderBlocked(ctx.spaceId, ctx.host, blocked);
      ctx.conn.reason ??= "placeholder_blocked";
      const message = `TurnPanel blocked this request to ${ctx.host}: ${EXPLANATION.placeholder_blocked}.`;
      res.writeHead(403, { "content-type": "text/plain", connection: "close" }).end(message);
      return;
    }
    const byName: Record<string, string | string[]> = {};
    for (const [k, v] of headers) {
      const cur = byName[k];
      byName[k] = cur === undefined ? v : Array.isArray(cur) ? [...cur, v] : [cur, v];
    }
    const out = https.request({
      host: ctx.addresses[0],
      port: ctx.port,
      servername: isIP(ctx.host) ? undefined : ctx.host, // verification is against the real name, not the pinned address
      method: req.method,
      path: req.url,
      headers: byName,
      agent: false,
      ...this.opts.upstreamTls,
    });
    out.on("response", (up) => {
      const keep: string[] = [];
      for (let i = 0; i < up.rawHeaders.length; i += 2) {
        if (!HOP_BY_HOP.has((up.rawHeaders[i] as string).toLowerCase()))
          keep.push(up.rawHeaders[i] as string, up.rawHeaders[i + 1] as string);
      }
      res.writeHead(up.statusCode ?? 502, up.statusMessage, keep);
      up.pipe(res);
    });
    out.on("error", () => {
      ctx.conn.reason ??= "upstream_failed";
      if (!res.headersSent)
        res.writeHead(502, { "content-type": "text/plain" }).end(`TurnPanel could not reach ${ctx.host}.`);
      else res.destroy();
    });
    req.pipe(out);
  }

  private async onMitmUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const ctx = this.mitmContexts.get(socket);
    if (!ctx) return void socket.destroy();
    const { headers, blocked } = this.rewrite(ctx, req.rawHeaders, req.url ?? "/");
    if (blocked.length > 0) {
      this.placeholderBlocked(ctx.spaceId, ctx.host, blocked);
      ctx.conn.reason ??= "placeholder_blocked";
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    const up = tls.connect({
      host: ctx.addresses[0],
      port: ctx.port,
      servername: isIP(ctx.host) ? undefined : ctx.host,
      ...this.opts.upstreamTls,
    });
    up.on("error", () => socket.destroy());
    up.once("secureConnect", () => {
      // Connection and Upgrade were stripped as hop-by-hop above; an upgrade needs both back.
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of headers) if (k.toLowerCase() !== "upgrade") lines.push(`${k}: ${v}`);
      lines.push(`Upgrade: ${req.headers.upgrade ?? "websocket"}`, "Connection: Upgrade");
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) up.write(head);
      pipeBoth(socket, up);
    });
  }
}

async function resolveAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((a) => a.address);
}

type First =
  | { kind: "tls"; serverName: string | undefined; buf: Buffer }
  | { kind: "http"; head: Extract<ReturnType<typeof parseHttpHead>, { status: "ok" }>; buf: Buffer }
  | { kind: "other"; buf: Buffer };

/** Reads until the first request is classifiable, then pauses the socket. Resolves undefined on close or timeout. */
function readFirst(socket: Socket): Promise<First | undefined> {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const done = (v: First | undefined) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.pause();
      resolve(v);
    };
    const onClose = () => done(undefined);
    const timer = setTimeout(() => done(undefined), 15_000);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (buf[0] === 0x16) {
        const hello = parseClientHello(buf);
        if (hello.status === "ok") return done({ kind: "tls", serverName: hello.serverName, buf });
        if (hello.status === "not_tls") return done({ kind: "other", buf });
        return;
      }
      const head = parseHttpHead(buf);
      if (head.status === "ok") return done({ kind: "http", head, buf });
      if (head.status === "invalid") return done({ kind: "other", buf });
    };
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.resume();
  });
}
