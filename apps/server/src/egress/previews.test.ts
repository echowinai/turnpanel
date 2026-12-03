import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { connect, createServer as createTcp, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@turnpanel/api";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../http/app.js";
import { MemoryAudit, session } from "../testing/fakes.js";
import { type GuestForwarder, GvproxyForwarder } from "./forwarder.js";
import { LoginCallbacks } from "./login-callbacks.js";
import { mountPreviews, type Previews } from "./previews.js";

const SPACE = "spc_test";

describe("previews", () => {
  let guest: http.Server;
  let guestPort: number;
  let audit: MemoryAudit;
  let app: Hono<AppEnv>;
  let previews: Previews;
  let listening: number[];
  let exposed: number[];
  let closed: number[];
  let person: string | undefined;
  let received: http.IncomingHttpHeaders;

  beforeEach(async () => {
    received = {};
    guest = http.createServer((req, res) => {
      received = req.headers;
      if (req.url === "/old") return void res.writeHead(302, { location: "/new" }).end();
      let body = "";
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () =>
        res.writeHead(200, { "content-type": "text/plain" }).end(`${req.method} ${req.url} ${body}`),
      );
    });
    await new Promise<void>((r) => guest.listen(0, "127.0.0.1", r));
    guestPort = (guest.address() as { port: number }).port;
    audit = new MemoryAudit();
    listening = [5173];
    exposed = [];
    closed = [];
    person = "usr_sam";
    // The guest port 5173 is "forwarded" to the local test server.
    const forwarder: GuestForwarder = {
      async expose(_space, port) {
        exposed.push(port);
        return { hostPort: guestPort, close: async () => void closed.push(port) };
      },
    };
    app = new Hono<AppEnv>();
    // The real app turns ApiErrors into their status (http/app.ts).
    app.onError((err) => {
      const e = ApiError.from(err);
      return new Response(JSON.stringify(e.toJSON()), { status: e.status });
    });
    app.use("*", async (c, next) => {
      c.set("principal", person ? session(person) : null);
      await next();
    });
    previews = mountPreviews(app, {
      auth: { authenticate: async () => (person ? session(person) : null) },
      trustedProxies: () => [],
      isMember: (p, s) => p === "usr_sam" && s === SPACE,
      listPorts: async () =>
        listening.map((port) => ({ port, proto: "tcp" as const, user: "space-runner", processName: "vite" })),
      forwarder,
      audit,
    });
  });

  afterEach(async () => {
    await new Promise((r) => guest.close(r));
  });

  const get = (path: string, init?: RequestInit) => app.request(`https://front.example.org${path}`, init);

  it("proxies a request under the prefix and strips the prefix", async () => {
    const res = await get(`/spaces/${SPACE}/ports/5173/app/index.html?x=1`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("GET /app/index.html?x=1 ");
  });

  it("sends a body through", async () => {
    const res = await get(`/spaces/${SPACE}/ports/5173/save`, { method: "POST", body: "hello" });
    expect(await res.text()).toBe("POST /save hello");
  });

  it("redirects a path without a trailing slash", async () => {
    const res = await get(`/spaces/${SPACE}/ports/5173`);
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe(`/spaces/${SPACE}/ports/5173/`);
  });

  it("keeps an app's root-relative redirect under the prefix", async () => {
    const res = await get(`/spaces/${SPACE}/ports/5173/old`);
    expect(res.headers.get("location")).toBe(`/spaces/${SPACE}/ports/5173/new`);
  });

  it("does not hand the person's credentials to the code in the space", async () => {
    await get(`/spaces/${SPACE}/ports/5173/`, {
      headers: { cookie: "better-auth.session_token=secret; theme=dark", authorization: "Bearer tp_key" },
    });
    expect(received.cookie).toBe("theme=dark");
    expect(received.authorization).toBeUndefined();
    expect(received.host).toBe("localhost:5173");
  });

  it("serves guest content sandboxed from the front door's origin", async () => {
    const res = await get(`/spaces/${SPACE}/ports/5173/`);
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
  });

  it("records preview.opened once per person and port", async () => {
    await get(`/spaces/${SPACE}/ports/5173/`);
    await get(`/spaces/${SPACE}/ports/5173/a`);
    const opened = audit.events.filter((e) => e.action === "preview.opened");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.target).toEqual({ type: "port", id: "5173", space: SPACE });
    expect(exposed).toEqual([5173]);
  });

  it("answers 404 for someone who is not a member, and does not open anything", async () => {
    person = "usr_priya";
    const res = await get(`/spaces/${SPACE}/ports/5173/`);
    expect(res.status).toBe(404);
    expect(exposed).toEqual([]);
    expect(audit.actions()).not.toContain("preview.opened");
  });

  it("answers 401 without a sign-in", async () => {
    person = undefined;
    expect((await get(`/spaces/${SPACE}/ports/5173/`)).status).toBe(401);
  });

  it("refuses job tokens", async () => {
    const res = await previews
      .reach({ caller: "job", personId: "usr_sam", spaces: [SPACE], origin: "internal" }, SPACE, 5173)
      .catch((e) => e);
    expect(res).toMatchObject({ code: "not_found" });
  });

  it("answers 404 and closes the forward when the port stops listening", async () => {
    await get(`/spaces/${SPACE}/ports/5173/`);
    listening = [];
    await previews.closeSpace(SPACE); // drops the cached port list as a stop would
    const res = await get(`/spaces/${SPACE}/ports/5173/`);
    expect(res.status).toBe(404);
    expect(closed).toEqual([5173]);
  });

  it("passes WebSockets through", async () => {
    const ws: Server = createTcp((sock) => {
      sock.once("data", (d) => {
        expect(d.toString()).toContain("GET /socket HTTP/1.1");
        expect(d.toString()).toContain("Host: localhost:5173");
        sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
        sock.on("data", (m) => sock.write(`echo:${m}`));
      });
    });
    await new Promise<void>((r) => ws.listen(0, "127.0.0.1", r));
    const wsPort = (ws.address() as { port: number }).port;
    const front = http.createServer();
    front.on("upgrade", (req, socket, head) => {
      if (!previews.upgrade(req, socket, head, "direct")) socket.destroy();
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    // Point the forward at the websocket server for this test.
    guestPort = wsPort;
    const client = connect((front.address() as { port: number }).port, "127.0.0.1");
    client.write(
      `GET /spaces/${SPACE}/ports/5173/socket HTTP/1.1\r\nHost: front.example.org\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
    );
    const reply = await new Promise<string>((resolve) => {
      let text = "";
      client.on("data", (d) => {
        text += d.toString();
        if (text.includes("\r\n\r\n") && !text.includes("echo:")) client.write("ping");
        if (text.includes("echo:ping")) resolve(text);
      });
    });
    expect(reply).toContain("101 Switching Protocols");
    expect(reply).toContain("echo:ping");
    client.destroy();
    front.close();
    ws.close();
  });

  it("does not take an upgrade that is not a preview", () => {
    expect(
      previews.upgrade(
        { url: "/api/v1/stream", headers: {}, rawHeaders: [], socket: {} } as never,
        {} as never,
        Buffer.alloc(0),
        "direct",
      ),
    ).toBe(false);
  });
});

// gvproxy is the VM network helper, and its API is a Unix socket; VMs do not run on Windows.
describe.skipIf(process.platform === "win32")("GvproxyForwarder and LoginCallbacks", () => {
  let dir: string;
  let api: http.Server;
  let calls: { path: string; body: Record<string, string> }[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tp-gv-"));
    calls = [];
    api = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => {
        body += d;
      });
      req.on("end", () => {
        calls.push({ path: req.url ?? "", body: JSON.parse(body) });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((r) => api.listen(join(dir, "a.sock"), r));
  });

  afterEach(async () => {
    await new Promise((r) => api.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("asks gvproxy to expose and unexpose a guest port", async () => {
    const fwd = new GvproxyForwarder(() => join(dir, "a.sock"));
    const exposed = await fwd.expose(SPACE, 3000);
    expect(calls[0]).toMatchObject({
      path: "/services/forwarder/expose",
      body: { local: `127.0.0.1:${exposed.hostPort}`, remote: "192.168.127.2:3000" },
    });
    await exposed.close();
    await exposed.close();
    expect(calls.filter((c) => c.path === "/services/forwarder/unexpose")).toHaveLength(1);
  });

  it("says so when the space is not running", async () => {
    await expect(new GvproxyForwarder(() => undefined).expose(SPACE, 3000)).rejects.toMatchObject({
      code: "space_offline",
    });
  });

  it("forwards a login callback on the same port and closes it on time", async () => {
    let fire: (() => void) | undefined;
    const callbacks = new LoginCallbacks({
      forwarder: new GvproxyForwarder(() => join(dir, "a.sock")),
      setTimer: (fn) => {
        fire = fn;
        return () => {};
      },
    });
    await callbacks.forward(SPACE, 1455);
    expect(calls[0]?.body).toMatchObject({ local: "127.0.0.1:1455", remote: "192.168.127.2:1455" });
    fire?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.at(-1)?.path).toBe("/services/forwarder/unexpose");
  });

  it("refuses privileged ports", async () => {
    const callbacks = new LoginCallbacks({ forwarder: new GvproxyForwarder(() => join(dir, "a.sock")) });
    await expect(callbacks.forward(SPACE, 80)).rejects.toMatchObject({ code: "invalid_input" });
  });
});
