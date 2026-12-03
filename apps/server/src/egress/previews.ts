import http, { type IncomingMessage } from "node:http";
import { connect as netConnect } from "node:net";
import { type Duplex, Readable } from "node:stream";
import { ApiError, type AuditRecordInput, type Principal } from "@turnpanel/api";
import type { Hono } from "hono";
import type { AppEnv, Authenticator } from "../http/app.js";
import { type Listener, requestOrigin } from "../http/origin.js";
import type { GuestPort } from "../runtime/types.js";
import type { Exposed, GuestForwarder } from "./forwarder.js";

export interface PreviewDeps {
  auth: Authenticator;
  trustedProxies: () => readonly string[];
  /** True when the person is a member of the space (or a workspace admin the broker lets in). */
  isMember(personId: string, spaceId: string): boolean;
  /** The ports listening in the space now (`ports.list` of the guest agent). */
  listPorts(spaceId: string): Promise<GuestPort[]>;
  forwarder: GuestForwarder;
  audit: { record(input: AuditRecordInput): unknown };
  now?: () => number;
  /**
   * Serve guest content under `Content-Security-Policy: sandbox`, so a page from a space cannot act
   * as the signed-in person on the front door's origin. On by default. It also stops apps that
   * need cookies, storage or same-origin requests of their own: those use the localhost or
   * wildcard-domain previews (vm-networking.md §5).
   */
  sandbox?: boolean;
}

const HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
]);
const PREFIX = /^\/spaces\/([^/]+)\/ports\/(\d{1,5})(\/.*)?$/;
const PORTS_TTL_MS = 2000;

/** Removes the person's TurnPanel credentials so code in the space never sees them. */
function guestCookies(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const kept = value.split(";").filter((c) => !c.trim().toLowerCase().includes("better-auth"));
  return kept.length ? kept.join(";").trim() : undefined;
}

export class Previews {
  private readonly open = new Map<string, Promise<Exposed>>();
  private readonly audited = new Set<string>();
  private readonly ports = new Map<string, { at: number; ports: number[] }>();
  private readonly now: () => number;

  constructor(private readonly deps: PreviewDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Checks the person, the port, opens the forward if needed, and records the first opening. */
  async reach(principal: Principal | null, spaceId: string, port: number): Promise<number> {
    if (!principal) throw new ApiError("unauthenticated", "Sign in to open this preview.");
    const personId = principal.personId;
    const allowedCaller = principal.caller === "session" || principal.caller === "key";
    const inScope = principal.spaces === "all" || principal.spaces.includes(spaceId);
    if (!personId || !allowedCaller || !inScope || !this.deps.isMember(personId, spaceId)) {
      // The same answer as a space that does not exist, so ports of other spaces are not probed.
      throw new ApiError("not_found", "There is no such space, or you are not a member of it.");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ApiError("invalid_input", `${port} is not a port number. Use a number from 1 to 65535.`);
    }
    if (!(await this.listening(spaceId)).includes(port)) {
      await this.close(spaceId, port);
      throw new ApiError(
        "not_found",
        `Nothing is listening on port ${port} in this space. Start the server, then reload.`,
      );
    }
    const key = `${spaceId}:${port}`;
    let exposed = this.open.get(key);
    if (!exposed) {
      exposed = this.deps.forwarder.expose(spaceId, port);
      this.open.set(key, exposed);
      exposed.catch(() => this.open.delete(key));
    }
    const hostPort = (await exposed).hostPort;
    const seen = `${key}:${personId}`;
    if (!this.audited.has(seen)) {
      this.audited.add(seen);
      this.deps.audit.record({
        actor: {
          type: "person",
          id: personId,
          person: personId,
          via: principal.caller === "key" ? "key" : "session",
          ...(principal.ip ? { ip: principal.ip } : {}),
        },
        action: "preview.opened",
        outcome: "success",
        target: { type: "port", id: String(port), space: spaceId },
        context: { space: spaceId },
        details: { port },
      });
    }
    return hostPort;
  }

  private async listening(spaceId: string): Promise<number[]> {
    const cached = this.ports.get(spaceId);
    if (cached && this.now() - cached.at < PORTS_TTL_MS) return cached.ports;
    const ports = (await this.deps.listPorts(spaceId)).map((p) => p.port);
    this.ports.set(spaceId, { at: this.now(), ports });
    return ports;
  }

  async close(spaceId: string, port: number): Promise<void> {
    const key = `${spaceId}:${port}`;
    const exposed = this.open.get(key);
    this.open.delete(key);
    for (const a of [...this.audited]) if (a.startsWith(`${key}:`)) this.audited.delete(a);
    await (await exposed?.catch(() => undefined))?.close();
  }

  /** Closes every preview of a space, for when it stops. */
  async closeSpace(spaceId: string): Promise<void> {
    this.ports.delete(spaceId);
    for (const key of [...this.open.keys()]) {
      if (key.startsWith(`${spaceId}:`)) await this.close(spaceId, Number(key.split(":")[1]));
    }
  }

  async serve(
    principal: Principal | null,
    request: Request,
    spaceId: string,
    port: number,
    rest: string,
  ): Promise<Response> {
    const hostPort = await this.reach(principal, spaceId, port);
    const url = new URL(request.url);
    const base = `/spaces/${spaceId}/ports/${port}`;
    const headers: Record<string, string | string[]> = {};
    request.headers.forEach((v, k) => {
      if (HOP.has(k) || k === "authorization" || k === "cookie" || k === "host") return;
      headers[k] = v;
    });
    const cookie = guestCookies(request.headers.get("cookie") ?? undefined);
    if (cookie) headers.cookie = cookie;
    // Dev servers often accept only localhost as Host.
    headers.host = `localhost:${port}`;
    headers["x-forwarded-host"] = url.host;
    headers["x-forwarded-proto"] = url.protocol.replace(":", "");
    headers["x-forwarded-prefix"] = base;

    return new Promise<Response>((resolve) => {
      const out = http.request(
        {
          host: "127.0.0.1",
          port: hostPort,
          method: request.method,
          path: `${rest || "/"}${url.search}`,
          headers,
          agent: false,
        },
        (res) => {
          const h = new Headers();
          for (let i = 0; i < res.rawHeaders.length; i += 2) {
            const name = res.rawHeaders[i] as string;
            let value = res.rawHeaders[i + 1] as string;
            if (HOP.has(name.toLowerCase())) continue;
            // An app that redirects to "/login" means its own root, which is under the prefix here.
            if (name.toLowerCase() === "location" && value.startsWith("/") && !value.startsWith("//"))
              value = `${base}${value}`;
            h.append(name, value);
          }
          if (this.deps.sandbox !== false) {
            h.set(
              "content-security-policy",
              "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads",
            );
          }
          const noBody = request.method === "HEAD" || [101, 204, 205, 304].includes(res.statusCode ?? 0);
          resolve(
            new Response(noBody ? null : (Readable.toWeb(res) as ReadableStream), {
              status: res.statusCode ?? 502,
              statusText: res.statusMessage,
              headers: h,
            }),
          );
        },
      );
      out.on("error", () =>
        resolve(
          new Response(`The server on port ${port} did not answer. Check that it is running in the space.`, {
            status: 502,
          }),
        ),
      );
      if (request.body && request.method !== "GET" && request.method !== "HEAD") {
        Readable.fromWeb(request.body as import("node:stream/web").ReadableStream).pipe(out);
      } else out.end();
    });
  }

  /**
   * Passes a WebSocket (or any upgrade) under `/spaces/<id>/ports/<port>/` through to the guest.
   * Returns false when the path is not a preview, so the caller can try its own routes.
   */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, listener: Listener): boolean {
    const url = new URL(req.url ?? "/", "http://localhost");
    const m = PREFIX.exec(url.pathname);
    if (!m) return false;
    const spaceId = decodeURIComponent(m[1] as string);
    const port = Number(m[2]);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      else if (v !== undefined) headers.set(k, v);
    }
    const { origin, ip } = requestOrigin(
      listener,
      req.socket.remoteAddress,
      headers,
      this.deps.trustedProxies(),
    );
    const fail = (e: unknown) => {
      const err = ApiError.from(e);
      socket.end(
        `HTTP/1.1 ${err.status} ${err.code}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify(err.toJSON())}`,
      );
    };
    void (async () => {
      const principal = await this.deps.auth.authenticate(headers, {
        origin,
        ip,
        userAgent: headers.get("user-agent") ?? undefined,
      });
      const hostPort = await this.reach(principal, spaceId, port);
      const lines = [`${req.method} ${m[3] || "/"}${url.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i] as string;
        const lower = name.toLowerCase();
        if (lower === "authorization" || lower === "host") continue;
        let value = req.rawHeaders[i + 1] as string;
        if (lower === "cookie") {
          const c = guestCookies(value);
          if (!c) continue;
          value = c;
        }
        if (/[\r\n]/.test(value)) continue;
        lines.push(`${name}: ${value}`);
      }
      lines.push(`Host: localhost:${port}`);
      const up = netConnect({ host: "127.0.0.1", port: hostPort });
      up.once("connect", () => {
        up.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      const end = () => {
        up.destroy();
        socket.destroy();
      };
      up.on("error", end);
      socket.on("error", end);
      up.on("close", end);
      socket.on("close", end);
    })().catch(fail);
    return true;
  }
}

/**
 * Mounts `https://<front door>/spaces/<spaceId>/ports/<port>/...` (vm-networking.md §5). Returns the
 * service, whose `upgrade` the HTTP listeners call for WebSockets (http/listen.ts, `upgrade`).
 */
export function mountPreviews(app: Hono<AppEnv>, deps: PreviewDeps): Previews {
  const previews = new Previews(deps);
  app.all("/spaces/:spaceId/ports/:port", (c) => {
    const url = new URL(c.req.url);
    return c.redirect(`${url.pathname}/${url.search}`, 308);
  });
  app.all("/spaces/:spaceId/ports/:port/*", async (c) => {
    const m = PREFIX.exec(new URL(c.req.url).pathname);
    return previews.serve(
      c.get("principal"),
      c.req.raw,
      c.req.param("spaceId"),
      Number(c.req.param("port")),
      m?.[3] ?? "/",
    );
  });
  return previews;
}
