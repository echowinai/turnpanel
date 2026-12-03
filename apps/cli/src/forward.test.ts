import { mkdtemp } from "node:fs/promises";
import http from "node:http";
import { connect, createServer as createTcp, type Server as TcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWebSocketStream, WebSocketServer } from "ws";
import { run } from "./cli.js";
import type { Deps } from "./context.js";
import { bindNextFree, startLocalForward } from "./forward.js";

const SPACE_ID = "spc_01hzyabcdefghjkmnpqrstvwxy";

/**
 * A stand-in for the organization: its tool routes, and the tunnel route that carries each WebSocket to a web server
 * that plays the dev server in the space.
 */
describe("turnpanel forward", () => {
  let devServer: http.Server;
  let front: http.Server;
  let url: string;
  let calls: { tool: string; body: Record<string, unknown> }[];
  let tunnelHeaders: http.IncomingHttpHeaders[];

  beforeEach(async () => {
    calls = [];
    tunnelHeaders = [];
    devServer = http.createServer((req, res) => res.end(`served ${req.url} from the space`));
    await new Promise<void>((r) => devServer.listen(0, "127.0.0.1", r));
    const devPort = (devServer.address() as { port: number }).port;
    const wss = new WebSocketServer({ noServer: true });
    front = http.createServer((req, res) => {
      let text = "";
      req.on("data", (d) => {
        text += d;
      });
      req.on("end", () => {
        const tool = (req.url ?? "").split("/tools/")[1] ?? "";
        calls.push({ tool, body: text ? JSON.parse(text) : {} });
        res.setHeader("content-type", "application/json");
        if (tool === "spaces.list")
          return res.end(JSON.stringify({ items: [{ id: SPACE_ID, name: "Website" }] }));
        if (tool === "ports.forward")
          return res.end(JSON.stringify({ forward: {}, needsConfirmation: false }));
        if (tool === "ports.stop") return res.end(JSON.stringify({ stopped: 1 }));
        res.statusCode = 404;
        res.end(JSON.stringify({ code: "not_found", message: "No such tool." }));
      });
    });
    front.on("upgrade", (req, socket, head) => {
      if (req.url !== `/api/v1/spaces/${SPACE_ID}/ports/8000/connect`) return socket.destroy();
      tunnelHeaders.push(req.headers);
      wss.handleUpgrade(req, socket, head, (ws) => {
        const stream = createWebSocketStream(ws);
        const tcp = connect(devPort, "127.0.0.1");
        stream.pipe(tcp);
        tcp.pipe(stream);
        stream.on("error", () => tcp.destroy());
        tcp.on("error", () => stream.destroy());
      });
    });
    await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    front.closeAllConnections();
    devServer.closeAllConnections();
    await new Promise((r) => front.close(r));
    await new Promise((r) => devServer.close(r));
  });

  const get = (port: number, path = "/") =>
    new Promise<string>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
          let body = "";
          res.on("data", (d) => {
            body += d;
          });
          res.on("end", () => resolve(body));
        })
        .on("error", reject);
    });

  it("serves the space's web server at localhost through the tunnel, with the CLI's credential", async () => {
    const forward = await startLocalForward({
      url,
      headers: { authorization: "Bearer tp_key_alex" },
      spaceId: SPACE_ID,
      port: 8000,
      localPort: 0,
    });
    try {
      expect(forward.host).toBe("127.0.0.1");
      expect(await get(forward.port, "/index.html")).toBe("served /index.html from the space");
      expect(tunnelHeaders[0]?.authorization).toBe("Bearer tp_key_alex");
    } finally {
      await forward.close();
    }
  });

  it("uses the next free port when the one asked for is taken", async () => {
    const taken = createTcp();
    const first = await bindNextFree(taken, 0, "127.0.0.1");
    const next = createTcp();
    try {
      const got = await bindNextFree(next, first, "127.0.0.1");
      expect(got).not.toBe(first);
      expect(got).toBeGreaterThan(0);
    } finally {
      await new Promise((r) => (next as TcpServer).close(r));
      await new Promise((r) => taken.close(r));
    }
  });

  it("listens on 127.0.0.1 only, unless the person allows the network", async () => {
    const local = await startLocalForward({ url, headers: {}, spaceId: SPACE_ID, port: 8000, localPort: 0 });
    const lan = await startLocalForward({
      url,
      headers: {},
      spaceId: SPACE_ID,
      port: 8000,
      localPort: 0,
      allowLan: true,
    });
    expect(local.host).toBe("127.0.0.1");
    expect(lan.host).toBe("0.0.0.0");
    await local.close();
    await lan.close();
  });

  it("records the forward for this run's device, reports where it listens, and stops it on Ctrl+C", async () => {
    let interrupt = () => {};
    const out: string[] = [];
    const deps: Deps = {
      env: {
        HOME: await mkdtemp(join(tmpdir(), "tp-cli-home-")),
        TURNPANEL_URL: url,
        TURNPANEL_TOKEN: "tp_key_alex",
      },
      fetch: (u, init) => fetch(u, init),
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      readStdin: async () => "",
      isTTY: false,
      run: async () => ({ code: 1, stdout: "" }),
      platform: "linux",
      sleep: async () => undefined,
      interrupted: () =>
        new Promise<void>((resolve) => {
          interrupt = resolve;
        }),
    };
    const done = run(["forward", "Website", "8000", "--local-port", "18431"], deps);
    for (let i = 0; i < 200 && !out.join("").includes("Press Ctrl+C"); i++)
      await new Promise((r) => setTimeout(r, 10));
    const bound = Number(/localhost:(\d+)/.exec(out.join(""))?.[1]);
    expect(await get(bound)).toBe("served / from the space");
    interrupt();
    expect(await done).toBe(0);

    const forwards = calls.filter((c) => c.tool === "ports.forward");
    const device = forwards[0]?.body.device as string;
    expect(device).toMatch(/^cli-[0-9a-f]{12}$/);
    expect(forwards[0]?.body).toEqual({ port: 8000, device, localPort: 18431 });
    expect(forwards[1]?.body).toEqual({ port: 8000, device, boundPort: bound });
    expect(calls.at(-1)).toEqual({ tool: "ports.stop", body: { port: 8000, device } });
    expect(out.join("")).toContain("Stopped forwarding.");
    // Nothing listens any more.
    await expect(get(bound)).rejects.toThrow();
  });

  it("explains a missing port", async () => {
    const out: string[] = [];
    const code = await run(["forward", "Website"], {
      env: { HOME: await mkdtemp(join(tmpdir(), "tp-cli-home-")), TURNPANEL_URL: url, TURNPANEL_TOKEN: "t" },
      fetch: (u, init) => fetch(u, init),
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      readStdin: async () => "",
      isTTY: false,
      run: async () => ({ code: 1, stdout: "" }),
      platform: "linux",
      sleep: async () => undefined,
    });
    expect(code).not.toBe(0);
    expect(out.join("")).toContain("turnpanel forward <space> <port>");
  });
});
