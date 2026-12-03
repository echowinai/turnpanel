import http from "node:http";
import { createServer as createTcp } from "node:net";
import type { portTools } from "@turnpanel/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type OwnerServer, startOwnerServer, waitFor } from "./testing/owner-server.js";

/**
 * Port forwarding through a whole server (vm-networking.md section 5a): the tools, the broker, the audit log and the
 * tunnel behind the server's own listener. Computer runs on this machine, so its port is this machine's own, and a
 * web server started here stands in for the dev server a job starts.
 */
describe("port forwarding end to end", () => {
  let o: OwnerServer;
  let dev: http.Server;
  let devPort: number;

  beforeAll(async () => {
    o = await startOwnerServer();
    dev = http.createServer((req, res) => res.end(`directory listing for ${req.url}`));
    await new Promise<void>((r) => dev.listen(0, "127.0.0.1", r));
    devPort = (dev.address() as { port: number }).port;
  }, 60_000);

  afterAll(async () => {
    dev.closeAllConnections();
    await new Promise((r) => dev.close(r));
    await o?.server.stop();
  });

  const space = () => o.server.superSpaceId;
  const tunnel = (port: number, origin?: string) =>
    new WebSocket(`${o.server.url.replace(/^http/, "ws")}/api/v1/spaces/${space()}/ports/${port}/connect`, {
      headers: { cookie: o.cookie(), ...(origin ? { origin } : {}) },
    } as unknown as string[]);

  /** Sends one HTTP request through a tunnel and resolves with what came back, or rejects when it was refused. */
  const fetchThrough = (port: number, origin?: string) =>
    new Promise<string>((resolve, reject) => {
      const ws = tunnel(port, origin);
      ws.binaryType = "arraybuffer";
      let got = "";
      ws.addEventListener("open", () => ws.send(new TextEncoder().encode("GET /notes/ HTTP/1.0\r\n\r\n")));
      ws.addEventListener("message", (e) => {
        got += new TextDecoder().decode(e.data as ArrayBuffer);
      });
      ws.addEventListener("error", () => reject(new Error("refused")));
      ws.addEventListener("close", () => (got ? resolve(got) : reject(new Error("closed"))));
    });

  it("refuses a tunnel to a port the person doesn't forward", async () => {
    await expect(fetchThrough(devPort)).rejects.toThrow();
  });

  it("serves the port through the tunnel once forwarded, logs it, and refuses again once stopped", async () => {
    const made = await o.tool("ports.forward", { port: devPort, device: "app-e2e" }, space());
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({
      forward: { status: "active", allowLan: false },
      needsConfirmation: false,
    });

    const answer = await fetchThrough(devPort, o.server.url);
    expect(answer).toContain("200 OK");
    expect(answer).toContain("directory listing for /notes/");

    // Another site's page can't use the person's cookie to open one.
    await expect(fetchThrough(devPort, "https://elsewhere.example.com")).rejects.toThrow();

    const listed = await o.tool<{ forwards: { port: number; device: string }[] }>("ports.list", {}, space());
    expect(listed.body.forwards).toEqual([expect.objectContaining({ port: devPort, device: "app-e2e" })]);

    await waitFor(
      async () => {
        const activity = await o.tool<{ items: { action: string; summary: string }[] }>(
          "activity.list",
          {},
          space(),
        );
        return activity.body.items.some((e) => e.action === "port.forwarded");
      },
      10_000,
      "port.forwarded in the activity",
    );

    expect((await o.tool("ports.stop", { port: devPort }, space())).body).toEqual({ stopped: 1 });
    await expect(fetchThrough(devPort)).rejects.toThrow();
  });
  it("runs a browser-requested server listener with no desktop process and stops it synchronously", async () => {
    const reservation = createTcp();
    await new Promise<void>((r) => reservation.listen(0, "127.0.0.1", r));
    const localPort = (reservation.address() as { port: number }).port;
    await new Promise<void>((r) => reservation.close(() => r()));
    const made = await o.tool<{ forward: portTools.PortForwardOut }>(
      "ports.forward",
      { port: devPort, localPort, host: "server" },
      space(),
    );
    expect(made.status).toBe(200);
    expect(made.body.forward.execution).toMatchObject({
      state: "listening",
      bindAddress: "127.0.0.1",
      port: localPort,
    });
    const url = made.body.forward.execution?.url as string;
    expect(await (await fetch(`${url}/headless/`)).text()).toBe("directory listing for /headless/");
    const listed = await o.tool<{ forwards: portTools.PortForwardOut[] }>("ports.list", {}, space());
    expect(listed.body.forwards[0]?.execution).toEqual(made.body.forward.execution);
    expect((await o.tool("ports.stop", { port: devPort }, space())).status).toBe(200);
    await expect(fetch(url)).rejects.toThrow();
  });
});
