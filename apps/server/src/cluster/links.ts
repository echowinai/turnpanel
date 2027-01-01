import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, request as httpsRequest, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { ApiError, type ErrorCode } from "@turnpanel/api";
import WebSocket, { WebSocketServer } from "ws";
import type { NodeCertificate } from "./node-cert.js";

/**
 * Node links (cluster.md section 4): one WebSocket with mutual TLS between each pair of nodes that
 * can reach each other, and HTTPS requests on the same certificates for bulk transfers.
 *
 * Certificates are only wrappers for keys. A peer is accepted when the key in its certificate is the
 * key of a node in the directory that has not been removed; nothing else is ever trusted, so a stolen
 * certificate for a removed node, or a node that was never admitted, is refused at the handshake.
 */

export interface PeerRecord {
  id: string;
  name: string;
  /** Base64 SPKI, as in the nodes table. */
  publicKey: string;
  /** `host:port` strings. */
  addresses: string[];
  removedAt: string | null;
}

export interface LinkOptions {
  selfId: string;
  cert: NodeCertificate;
  findByKey(publicKey: string): PeerRecord | undefined;
  findById(id: string): PeerRecord | undefined;
  /** This server's version, `major.minor.patch`. Nodes one minor version apart keep working together. */
  version: string;
  log?: (line: string) => void;
  random?: () => number;
  pingMs?: number;
  deadAfterMs?: number;
  /** Delay before redialling, doubled up to `maxBackoffMs` and spread by up to half. */
  backoffMs?: number;
  maxBackoffMs?: number;
}

export type RequestHandler = (params: unknown, from: PeerRecord) => Promise<unknown> | unknown;
export type MessageHandler = (params: unknown, from: PeerRecord) => void;

export interface HttpContext {
  /** The admitted node making the request, or undefined for a node that is not in the directory. */
  peer: PeerRecord | undefined;
  /** The key in the caller's certificate, undefined when it presented none. */
  publicKey: string | undefined;
  url: URL;
}
export type HttpRoute = (req: IncomingMessage, res: ServerResponse, ctx: HttpContext) => Promise<void> | void;

type Frame =
  | { t: "hello"; id: string; version: string }
  | { t: "req"; id: number; m: string; p: unknown }
  | { t: "res"; id: number; ok: true; r: unknown }
  | { t: "res"; id: number; ok: false; e: { code: ErrorCode; message: string } }
  | { t: "msg"; m: string; p: unknown };

const PROTOCOL_CLOSE_SKEW = 4426;
const CLOSE_REMOVED = 4403;
const CLOSE_DUPLICATE = 4409;

export function spkiOfPeer(socket: TLSSocket): string | undefined {
  const cert = socket.getPeerX509Certificate();
  return cert ? cert.publicKey.export({ type: "spki", format: "der" }).toString("base64") : undefined;
}

/** True when two `major.minor.patch` versions may work together: same major, minors at most one apart. */
export function versionsCompatible(a: string, b: string): boolean {
  const [am, an] = a.split(".").map(Number);
  const [bm, bn] = b.split(".").map(Number);
  if (am === undefined || an === undefined || bm === undefined || bn === undefined) return false;
  if ([am, an, bm, bn].some(Number.isNaN)) return false;
  return am === bm && Math.abs(an - bn) <= 1;
}

class Link {
  ready = false;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private lastSeen = Date.now();
  private pinger: NodeJS.Timeout | undefined;

  constructor(
    readonly peer: PeerRecord,
    readonly ws: WebSocket,
    /** The node that opened the connection. */
    readonly initiator: string,
    private readonly hub: NodeLinks,
    pingMs: number,
    deadAfterMs: number,
  ) {
    ws.on("message", (data) => {
      this.lastSeen = Date.now();
      this.onFrame(data.toString());
    });
    ws.on("pong", () => {
      this.lastSeen = Date.now();
    });
    ws.on("close", () => this.onClose());
    ws.on("error", () => ws.terminate());
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastSeen > deadAfterMs) {
        ws.terminate();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, pingMs);
    this.pinger.unref();
  }

  sendFrame(frame: Frame): boolean {
    if (this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new ApiError(
            "unavailable",
            `${this.peer.name} didn't answer ${method} in time. Check it is on and reachable.`,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      if (!this.sendFrame({ t: "req", id, m: method, p: params })) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new ApiError("unavailable", `The link to ${this.peer.name} is down.`));
      }
    });
  }

  private onFrame(text: string): void {
    let frame: Frame;
    try {
      frame = JSON.parse(text) as Frame;
    } catch {
      this.ws.close(1003, "bad frame");
      return;
    }
    switch (frame.t) {
      case "hello":
        this.hub.onHello(this, frame);
        return;
      case "res": {
        const p = this.pending.get(frame.id);
        if (!p) return;
        this.pending.delete(frame.id);
        clearTimeout(p.timer);
        if (frame.ok) p.resolve(frame.r);
        else p.reject(new ApiError(frame.e.code, frame.e.message));
        return;
      }
      case "req":
        if (!this.ready) return;
        void this.hub.runRequest(this, frame.id, frame.m, frame.p);
        return;
      case "msg":
        if (this.ready) this.hub.runMessage(this, frame.m, frame.p);
    }
  }

  private onClose(): void {
    if (this.pinger) clearInterval(this.pinger);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new ApiError("unavailable", `The link to ${this.peer.name} went down.`));
    }
    this.pending.clear();
    this.hub.onClosed(this);
  }

  close(code: number, reason: string): void {
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
  }
}

/** All of this node's links and its HTTPS listener. */
export class NodeLinks {
  private server: Server | undefined;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 * 1024 });
  private readonly links = new Map<string, Link>();
  private readonly dialers = new Map<string, { stop: boolean; attempt: number; timer?: NodeJS.Timeout }>();
  private readonly handlers = new Map<string, RequestHandler>();
  private readonly messages = new Map<string, MessageHandler>();
  private readonly routes: { prefix: string; handler: HttpRoute; allowUnknown: boolean }[] = [];
  private readonly upCallbacks = new Set<(peer: PeerRecord) => void>();
  private readonly downCallbacks = new Set<(peer: PeerRecord) => void>();
  private readonly refusals = new Set<(why: string, peerKey: string | undefined) => void>();
  private closed = false;
  private readonly random: () => number;
  private readonly pingMs: number;
  private readonly deadAfterMs: number;

  constructor(private readonly opts: LinkOptions) {
    this.random = opts.random ?? Math.random;
    this.pingMs = opts.pingMs ?? 5000;
    this.deadAfterMs = opts.deadAfterMs ?? 15_000;
  }

  // -------------------------------------------------------------------------------------------
  // Listening

  async listen(port: number, host: string): Promise<number> {
    const server = createServer(
      {
        key: this.opts.cert.keyPem,
        cert: this.opts.cert.certPem,
        requestCert: true,
        // Peers are checked against the directory by key, not against a certificate authority.
        rejectUnauthorized: false,
        minVersion: "TLSv1.3",
      },
      (req, res) => void this.onHttp(req, res),
    );
    server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    server.on("tlsClientError", () => undefined);
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    return (server.address() as AddressInfo).port;
  }

  /**
   * Listens on another address, on the same port. A node that only listened on loopback while it was
   * alone starts listening on every interface when the first invite is made (cluster.md section 4).
   */
  async rebind(host: string): Promise<number> {
    const old = this.server;
    const port = old ? (old.address() as AddressInfo).port : 0;
    if (old) {
      old.closeAllConnections();
      await new Promise<void>((r) => old.close(() => r()));
    }
    return this.listen(port, host);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const d of this.dialers.values()) {
      d.stop = true;
      if (d.timer) clearTimeout(d.timer);
    }
    for (const l of this.links.values()) l.close(1001, "shutting down");
    this.wss.close();
    const server = this.server;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  private peerFor(socket: TLSSocket): { publicKey: string | undefined; peer: PeerRecord | undefined } {
    const publicKey = spkiOfPeer(socket);
    const peer = publicKey ? this.opts.findByKey(publicKey) : undefined;
    return { publicKey, peer: peer && !peer.removedAt ? peer : undefined };
  }

  private refuse(why: string, publicKey: string | undefined): void {
    this.opts.log?.(`Refused a connection: ${why}`);
    for (const r of this.refusals) r(why, publicKey);
  }

  /** Called with every refused connection, so removed nodes that keep trying show up in the audit log. */
  onRefused(fn: (why: string, publicKey: string | undefined) => void): void {
    this.refusals.add(fn);
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const tls = req.socket as TLSSocket;
    const { publicKey, peer } = this.peerFor(tls);
    if (new URL(req.url ?? "/", "https://node").pathname !== "/link" || !peer) {
      const known = publicKey ? this.opts.findByKey(publicKey) : undefined;
      this.refuse(
        known?.removedAt
          ? `${known.name} was removed from the organization`
          : "an unknown node tried to link",
        publicKey,
      );
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.adopt(peer, ws, peer.id));
  }

  // -------------------------------------------------------------------------------------------
  // HTTPS routes (bulk transfers, pairing)

  route(prefix: string, handler: HttpRoute, opts: { allowUnknown?: boolean } = {}): void {
    this.routes.push({ prefix, handler, allowUnknown: opts.allowUnknown ?? false });
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { publicKey, peer } = this.peerFor(req.socket as TLSSocket);
    const url = new URL(req.url ?? "/", "https://node");
    const route = this.routes.find((r) => url.pathname.startsWith(r.prefix));
    if (!route || !publicKey || (!peer && !route.allowUnknown)) {
      if (route && publicKey) this.refuse("an unknown or removed node asked for a transfer", publicKey);
      res.writeHead(route ? 403 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: route ? "This node isn't part of the organization." : "Not found." }));
      return;
    }
    try {
      await route.handler(req, res, { peer, publicKey, url });
    } catch (e) {
      const err = ApiError.from(e);
      if (!res.headersSent) res.writeHead(err.status ?? 500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err.message, code: err.code }));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Dialling

  /** Keeps a link to this node open, redialling with jittered backoff. */
  maintain(peerId: string): void {
    if (this.closed || peerId === this.opts.selfId || this.dialers.has(peerId)) return;
    const dialer = { stop: false, attempt: 0, timer: undefined as NodeJS.Timeout | undefined };
    this.dialers.set(peerId, dialer);
    const loop = async (): Promise<void> => {
      if (dialer.stop || this.closed) return;
      const peer = this.opts.findById(peerId);
      if (!peer || peer.removedAt) {
        this.dialers.delete(peerId);
        return;
      }
      if (!this.links.has(peerId)) {
        const ok = await this.dialOnce(peer).catch(() => false);
        dialer.attempt = ok ? 0 : dialer.attempt + 1;
      }
      const base = this.opts.backoffMs ?? 500;
      const delay = this.links.has(peerId)
        ? 2000
        : Math.min(this.opts.maxBackoffMs ?? 30_000, base * 2 ** Math.min(dialer.attempt, 8));
      dialer.timer = setTimeout(() => void loop(), delay * (0.5 + this.random() * 0.5));
      dialer.timer.unref();
    };
    void loop();
  }

  /** Stops dialling and closes the link, for a node that was removed. */
  forget(peerId: string): void {
    const d = this.dialers.get(peerId);
    if (d) {
      d.stop = true;
      if (d.timer) clearTimeout(d.timer);
      this.dialers.delete(peerId);
    }
    this.links.get(peerId)?.close(CLOSE_REMOVED, "removed from the organization");
  }

  /** Closes links to nodes that have been removed since they connected, except those in `grace`. */
  revalidate(grace?: ReadonlySet<string>): void {
    for (const [id, link] of this.links) {
      if (grace?.has(id)) continue;
      const current = this.opts.findById(id);
      if (!current || current.removedAt) this.forget(id);
      else if (current.publicKey !== link.peer.publicKey) link.close(CLOSE_REMOVED, "key changed");
    }
  }

  private async dialOnce(peer: PeerRecord): Promise<boolean> {
    for (const address of peer.addresses) {
      const [host, portText] = splitAddress(address);
      if (!host || !portText) continue;
      const ok = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`wss://${address}/link`, {
          key: this.opts.cert.keyPem,
          cert: this.opts.cert.certPem,
          rejectUnauthorized: false,
          minVersion: "TLSv1.3",
          handshakeTimeout: 5000,
        });
        let settled = false;
        const done = (v: boolean): void => {
          if (!settled) {
            settled = true;
            resolve(v);
          }
        };
        ws.on("upgrade", (res) => {
          // The server is who we expected only if its key is the one in the directory.
          const key = spkiOfPeer(res.socket as TLSSocket);
          if (key !== peer.publicKey) {
            this.opts.log?.(
              `The node at ${address} isn't ${peer.name}; its key doesn't match the directory.`,
            );
            ws.terminate();
            done(false);
          }
        });
        ws.on("open", () => {
          this.adopt(peer, ws, this.opts.selfId);
          done(true);
        });
        ws.on("error", () => done(false));
        ws.on("close", () => done(false));
      });
      if (ok) return true;
    }
    return false;
  }

  /** An HTTPS request to a peer, with the server's key checked before anything is sent. */
  async fetch(
    target: { address: string; publicKey: string },
    options: {
      method: string;
      path: string;
      headers?: Record<string, string>;
      body?: Buffer;
      timeoutMs?: number;
    },
  ): Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }> {
    const socket = await this.pinnedSocket(target.address, target.publicKey);
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          // With no agent, the request uses exactly the socket we already checked.
          createConnection: () => socket,
          method: options.method,
          path: options.path,
          headers: {
            ...options.headers,
            ...(options.body ? { "content-length": String(options.body.length) } : {}),
          },
          timeout: options.timeoutMs ?? 60_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
          );
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new Error("The request timed out.")));
      req.on("error", reject);
      req.end(options.body);
    });
  }

  private pinnedSocket(address: string, publicKey: string): Promise<TLSSocket> {
    const [host, portText] = splitAddress(address);
    return new Promise((resolve, reject) => {
      const socket = tlsConnect({
        host,
        port: Number(portText),
        key: this.opts.cert.keyPem,
        cert: this.opts.cert.certPem,
        rejectUnauthorized: false,
        minVersion: "TLSv1.3",
        servername: "",
      });
      socket.once("secureConnect", () => {
        if (spkiOfPeer(socket) !== publicKey) {
          socket.destroy();
          reject(
            new ApiError(
              "forbidden",
              `The node at ${address} isn't the one expected: its key doesn't match. Nothing was sent.`,
            ),
          );
          return;
        }
        resolve(socket);
      });
      socket.once("error", reject);
    });
  }

  /** Fetches from an admitted node by its directory record. */
  async fetchFrom(
    nodeId: string,
    options: {
      method: string;
      path: string;
      headers?: Record<string, string>;
      body?: Buffer;
      timeoutMs?: number;
    },
  ): Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }> {
    const peer = this.opts.findById(nodeId);
    if (!peer || peer.removedAt)
      throw new ApiError("not_found", `${nodeId} isn't a node in this organization.`);
    let last: unknown;
    for (const address of peer.addresses) {
      try {
        return await this.fetch({ address, publicKey: peer.publicKey }, options);
      } catch (e) {
        last = e;
      }
    }
    throw last instanceof Error ? last : new ApiError("unavailable", `${peer.name} can't be reached.`);
  }

  // -------------------------------------------------------------------------------------------
  // Links in use

  private adopt(peer: PeerRecord, ws: WebSocket, initiator: string): void {
    const existing = this.links.get(peer.id);
    if (existing && existing.ws.readyState === WebSocket.OPEN) {
      // Both nodes dialled at once. Every node applies the same rule, so both keep the same link:
      // the one opened by the lower id, and a newer one replaces an older one from the same side.
      const keepNew = initiator < existing.initiator || initiator === existing.initiator;
      if (!keepNew) {
        ws.close(CLOSE_DUPLICATE, "duplicate link");
        return;
      }
      this.links.delete(peer.id);
      existing.close(CLOSE_DUPLICATE, "replaced");
    }
    const link = new Link(peer, ws, initiator, this, this.pingMs, this.deadAfterMs);
    this.links.set(peer.id, link);
    link.sendFrame({ t: "hello", id: this.opts.selfId, version: this.opts.version });
  }

  onHello(link: Link, hello: Extract<Frame, { t: "hello" }>): void {
    if (hello.id !== link.peer.id) {
      link.close(1008, "unexpected node id");
      return;
    }
    if (!versionsCompatible(hello.version, this.opts.version)) {
      this.opts.log?.(
        `${link.peer.name} runs ${hello.version} and this node runs ${this.opts.version}. Nodes can be one minor version apart; update one of them.`,
      );
      link.close(PROTOCOL_CLOSE_SKEW, "version skew");
      return;
    }
    if (link.ready) return;
    link.ready = true;
    for (const cb of this.upCallbacks) cb(link.peer);
  }

  onClosed(link: Link): void {
    if (this.links.get(link.peer.id) === link) {
      this.links.delete(link.peer.id);
      if (link.ready) for (const cb of this.downCallbacks) cb(link.peer);
    }
  }

  async runRequest(link: Link, id: number, method: string, params: unknown): Promise<void> {
    const handler = this.handlers.get(method);
    try {
      if (!handler) throw new ApiError("not_found", `This node doesn't handle ${method}.`);
      const r = await handler(params, link.peer);
      link.sendFrame({ t: "res", id, ok: true, r: r ?? null });
    } catch (e) {
      const err = ApiError.from(e);
      link.sendFrame({ t: "res", id, ok: false, e: { code: err.code, message: err.message } });
    }
  }

  runMessage(link: Link, method: string, params: unknown): void {
    try {
      this.messages.get(method)?.(params, link.peer);
    } catch (e) {
      this.opts.log?.(
        `Handling ${method} from ${link.peer.name} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  handle(method: string, fn: RequestHandler): void {
    this.handlers.set(method, fn);
  }

  onMessage(method: string, fn: MessageHandler): void {
    this.messages.set(method, fn);
  }

  onUp(fn: (peer: PeerRecord) => void): () => void {
    this.upCallbacks.add(fn);
    return () => this.upCallbacks.delete(fn);
  }

  onDown(fn: (peer: PeerRecord) => void): void {
    this.downCallbacks.add(fn);
  }

  isUp(nodeId: string): boolean {
    return this.links.get(nodeId)?.ready === true;
  }

  upNodes(): string[] {
    return [...this.links.entries()].filter(([, l]) => l.ready).map(([id]) => id);
  }

  request(nodeId: string, method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    const link = this.links.get(nodeId);
    if (!link?.ready) {
      return Promise.reject(
        new ApiError("unavailable", `${this.opts.findById(nodeId)?.name ?? nodeId} is offline.`),
      );
    }
    return link.request(method, params, timeoutMs);
  }

  send(nodeId: string, method: string, params: unknown): boolean {
    const link = this.links.get(nodeId);
    return link?.ready === true && link.sendFrame({ t: "msg", m: method, p: params });
  }
}

function splitAddress(address: string): [string, string] {
  const i = address.lastIndexOf(":");
  return i < 0 ? [address, ""] : [address.slice(0, i).replace(/^\[|\]$/g, ""), address.slice(i + 1)];
}
