import type { IncomingMessage } from "node:http";
import { connect as netConnect } from "node:net";
import type { Duplex } from "node:stream";
import { ApiError, type Principal } from "@turnpanel/api";
import { createWebSocketStream, WebSocketServer } from "ws";
import type { Exposed, GuestForwarder } from "../egress/forwarder.js";
import type { Authenticator } from "../http/app.js";
import { type Listener, pageIsOurs, requestOrigin } from "../http/origin.js";

const PATH = /^\/api\/v1\/spaces\/([^/]+)\/ports\/(\d{1,5})\/connect$/;

export interface PortTunnelDeps {
  auth: Authenticator;
  trustedProxies: () => readonly string[];
  /** The broker's answer for ports.forward in the space: members who may act there, nobody else. */
  mayForward(principal: Principal, spaceId: string): boolean;
  /** The person has an active forward of this port (PortForwarding.mayTunnel). */
  hasForward(personId: string, spaceId: string, port: number): boolean;
  /** The space is homed on this node. */
  homedHere(spaceId: string): boolean;
  /** No VM: the space's ports are this node's own loopback ports. */
  onHost(spaceId: string): boolean;
  running(spaceId: string): boolean;
  forwarder: GuestForwarder;
}

function refuse(socket: Duplex, e: unknown): void {
  const err = ApiError.from(e);
  socket.end(
    `HTTP/1.1 ${err.status} ${err.code}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify(err.toJSON())}`,
  );
}

/**
 * The tunnel behind a port forward (vm-networking.md section 5a): a WebSocket at
 * `/api/v1/spaces/<spaceId>/ports/<port>/connect` whose binary messages are one TCP connection to that port in the
 * space. The person's device opens one per connection it accepts on its own loopback. Only the person who owns an
 * active forward of the port may open it, so a forward stays private to them.
 */
export class PortTunnels {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly exposed = new Map<string, Promise<Exposed>>();
  private readonly open = new Map<string, Set<{ personId: string; stream: Duplex }>>();

  constructor(private readonly d: PortTunnelDeps) {}

  /** Checks the caller and finds the address on this node that reaches the port. */
  async reach(principal: Principal | null, spaceId: string, port: number): Promise<number> {
    if (!principal?.personId) throw new ApiError("unauthenticated", "Sign in to use this forward.");
    const allowedCaller = principal.caller === "session" || principal.caller === "key";
    if (!allowedCaller || !this.d.mayForward(principal, spaceId)) {
      // The same answer as a space that doesn't exist, so other spaces' ports are not probed.
      throw new ApiError("not_found", "There is no such space, or you can't forward its ports.");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new ApiError("invalid_input", `${port} is not a port number. Use a number from 1 to 65535.`);
    if (!this.d.hasForward(principal.personId, spaceId, port))
      throw new ApiError(
        "forbidden",
        `You don't forward port ${port} from this space. Forward it first (ports.forward); forwards are private to whoever made them.`,
      );
    if (!this.d.homedHere(spaceId))
      throw new ApiError(
        "unavailable",
        "This space runs on another node. Connect to that node to forward its ports.",
      );
    if (this.d.onHost(spaceId)) return port;
    if (!this.d.running(spaceId))
      throw new ApiError(
        "space_offline",
        "Waiting for the space: it isn't running. The forward resumes once it is.",
      );
    const key = `${spaceId}:${port}`;
    let exposed = this.exposed.get(key);
    if (!exposed) {
      exposed = this.d.forwarder.expose(spaceId, port);
      this.exposed.set(key, exposed);
      exposed.catch(() => this.exposed.delete(key));
    }
    return (await exposed).hostPort;
  }

  /** Takes a WebSocket upgrade for a tunnel path; false for any other path. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, listener: Listener): boolean {
    const url = new URL(req.url ?? "/", "http://localhost");
    const m = PATH.exec(url.pathname);
    if (!m) return false;
    const spaceId = decodeURIComponent(m[1] as string);
    const port = Number(m[2]);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      else if (v !== undefined) headers.set(k, v);
    }
    // A page on another site must not open a tunnel with the person's cookie: a browser sends Origin, and it must be
    // this server. The desktop app's page is this server's own; the CLI sends none.
    if (!pageIsOurs(headers, [])) {
      refuse(socket, new ApiError("forbidden", "A page from another site can't open a port forward."));
      return true;
    }
    const { origin, ip } = requestOrigin(
      listener,
      req.socket.remoteAddress,
      headers,
      this.d.trustedProxies(),
    );
    void (async () => {
      const principal = await this.d.auth.authenticate(headers, {
        origin,
        ip,
        userAgent: headers.get("user-agent") ?? undefined,
      });
      const target = await this.reach(principal, spaceId, port);
      const personId = principal?.personId as string;
      this.wss.handleUpgrade(req, socket, head, (ws) => this.pipe(ws, spaceId, port, personId, target));
    })().catch((e) => refuse(socket, e));
    return true;
  }

  private pipe(
    ws: import("ws").WebSocket,
    spaceId: string,
    port: number,
    personId: string,
    target: number,
  ): void {
    const key = `${spaceId}:${port}`;
    const stream = createWebSocketStream(ws);
    const tcp = netConnect({ host: "127.0.0.1", port: target });
    const entry = { personId, stream };
    const set = this.open.get(key) ?? new Set<{ personId: string; stream: Duplex }>();
    set.add(entry);
    this.open.set(key, set);
    const closeWs = (code: number, reason: string) => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
    };
    // Nothing listens on the port (yet): the close says why, for the device to show.
    tcp.on("error", () => closeWs(1011, `Nothing answered on port ${port} in the space.`));
    tcp.on("close", () => {
      set.delete(entry);
      closeWs(1000, "The connection in the space ended.");
    });
    stream.on("error", () => tcp.destroy());
    stream.on("close", () => {
      set.delete(entry);
      tcp.destroy();
    });
    stream.pipe(tcp);
    tcp.pipe(stream);
  }

  /** Ends a person's open connections to a port, once they stopped forwarding it. */
  closePerson(spaceId: string, port: number, personId: string): void {
    for (const e of this.open.get(`${spaceId}:${port}`) ?? [])
      if (e.personId === personId) e.stream.destroy();
  }

  async closePort(spaceId: string, port: number): Promise<void> {
    const key = `${spaceId}:${port}`;
    for (const e of this.open.get(key) ?? []) e.stream.destroy();
    this.open.delete(key);
    const exposed = this.exposed.get(key);
    this.exposed.delete(key);
    await (await exposed?.catch(() => undefined))?.close();
  }

  async closeAll(): Promise<void> {
    for (const key of new Set([...this.exposed.keys(), ...this.open.keys()])) {
      const split = key.lastIndexOf(":");
      await this.closePort(key.slice(0, split), Number(key.slice(split + 1)));
    }
  }

  /** Forgets a stopped space's exposures; its devices see "Waiting for space" and connect again once it runs. */
  async closeSpace(spaceId: string): Promise<void> {
    for (const key of new Set([...this.exposed.keys(), ...this.open.keys()])) {
      if (key.startsWith(`${spaceId}:`)) await this.closePort(spaceId, Number(key.slice(spaceId.length + 1)));
    }
  }
}
