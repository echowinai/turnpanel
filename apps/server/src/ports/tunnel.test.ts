import http from "node:http";
import { createServer as createTcp, type Server, type Socket } from "node:net";
import type { Principal } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GuestForwarder } from "../egress/forwarder.js";
import { session } from "../testing/fakes.js";
import { PortTunnels } from "./tunnel.js";

const SPACE = "spc_alpha";

/** A non-HTTP service in the space: it answers each line with "pong <line>", like a database would answer a query. */
function lineService(): Promise<{ server: Server; port: number; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createTcp((s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("data", (d) => s.write(`pong ${d.toString().trim()}\n`));
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as { port: number }).port, sockets }),
    ),
  );
}

describe("port tunnels", () => {
  let front: http.Server;
  let base: string;
  let service: Awaited<ReturnType<typeof lineService>>;
  let tunnels: PortTunnels;
  let who: Principal | null;
  let forwards: Set<string>;
  let running: boolean;
  let exposed: number[];

  beforeEach(async () => {
    service = await lineService();
    who = session("usr_sam");
    forwards = new Set([`usr_sam:${SPACE}:5432`]);
    running = true;
    exposed = [];
    const forwarder: GuestForwarder = {
      async expose(_space, port) {
        exposed.push(port);
        return { hostPort: service.port, close: async () => {} };
      },
    };
    tunnels = new PortTunnels({
      auth: { authenticate: async () => who },
      trustedProxies: () => [],
      mayForward: (p, spaceId) => spaceId === SPACE && p.personId !== "usr_outsider",
      hasForward: (personId, spaceId, port) => forwards.has(`${personId}:${spaceId}:${port}`),
      homedHere: () => true,
      onHost: () => false,
      running: () => running,
      forwarder,
    });
    front = http.createServer((_req, res) => res.writeHead(404).end());
    front.on("upgrade", (req, socket, head) => {
      if (!tunnels.upgrade(req, socket, head, "direct")) socket.destroy();
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    base = `ws://127.0.0.1:${(front.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    front.closeAllConnections();
    await new Promise((r) => front.close(r));
    for (const s of service.sockets) s.destroy();
    await new Promise((r) => service.server.close(r));
  });

  const path = (port: number) => `/api/v1/spaces/${SPACE}/ports/${port}/connect`;

  /** Opens a tunnel and resolves once it is open, with every received chunk as text. */
  function open(port: number, headers: Record<string, string> = {}) {
    const ws = new WebSocket(`${base}${path(port)}`, { headers } as unknown as string[]);
    ws.binaryType = "arraybuffer";
    const received: string[] = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
    );
    ws.addEventListener("message", (e) => received.push(Buffer.from(e.data as ArrayBuffer).toString()));
    const opened = new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("refused")));
    });
    return { ws, received, opened, closed };
  }

  /** The HTTP answer to a tunnel handshake that is refused. */
  function refusal(
    port: number,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(`http://${base.slice(5)}${path(port)}`, {
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          ...headers,
        },
      });
      req.on("upgrade", () => reject(new Error("the tunnel opened")));
      req.on("response", (res) => {
        let body = "";
        res.on("data", (d) => {
          body += d;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };

  it("carries a raw TCP conversation to the port in the space", async () => {
    const t = open(5432);
    await t.opened;
    t.ws.send(new TextEncoder().encode("select 1\n"));
    await until(() => t.received.join("").includes("pong select 1"));
    expect(exposed).toEqual([5432]);
    // A second connection reuses the exposed port.
    const u = open(5432);
    await u.opened;
    u.ws.send(new TextEncoder().encode("again\n"));
    await until(() => u.received.join("").includes("pong again"));
    expect(exposed).toEqual([5432]);
    t.ws.close();
    u.ws.close();
  });

  it("is only for the person who forwards the port", async () => {
    who = session("usr_priya");
    const r = await refusal(5432);
    expect(r.status).toBe(403);
    expect(JSON.parse(r.body)).toMatchObject({ code: "forbidden" });
    expect(exposed).toEqual([]);
  });

  it("refuses people who can't forward in the space as if it didn't exist", async () => {
    who = session("usr_outsider");
    expect((await refusal(5432)).status).toBe(404);
    who = null;
    expect((await refusal(5432)).status).toBe(401);
  });

  it("refuses job credentials: a job can't reach the person's computer", async () => {
    who = { caller: "job", personId: "usr_sam", spaces: [SPACE], jobId: "job_x", origin: "internal" };
    expect((await refusal(5432)).status).toBe(404);
  });

  it("refuses a page from another site", async () => {
    const r = await refusal(5432, { origin: "https://elsewhere.example.com" });
    expect(r.status).toBe(403);
    expect(r.body).toContain("another site");
  });

  it("says it is waiting while the space isn't running", async () => {
    running = false;
    const r = await refusal(5432);
    expect(JSON.parse(r.body)).toMatchObject({ code: "space_offline" });
    expect(r.body).toContain("Waiting for the space");
  });

  it("ends the person's open connections once they stop forwarding", async () => {
    const t = open(5432);
    await t.opened;
    await until(() => service.sockets.size === 1);
    forwards.clear();
    tunnels.closePerson(SPACE, 5432, "usr_sam");
    await t.closed;
    await until(() => service.sockets.size === 0);
  });

  it("closes with a reason when nothing listens on the port", async () => {
    forwards.add(`usr_sam:${SPACE}:6000`);
    // The forwarder points at a port nothing listens on.
    await new Promise((r) => service.server.close(r));
    const t = open(6000);
    const closed = await t.closed;
    expect(closed.reason).toContain("Nothing answered on port 6000");
  });

  it("forgets a stopped space's exposures and exposes the port again when it runs", async () => {
    const t = open(5432);
    await t.opened;
    await tunnels.closeSpace(SPACE);
    await t.closed;
    const u = open(5432);
    await u.opened;
    expect(exposed).toEqual([5432, 5432]);
    u.ws.close();
  });
});
