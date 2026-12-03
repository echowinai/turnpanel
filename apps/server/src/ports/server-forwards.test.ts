import { connect, createServer, type Server, type Socket } from "node:net";
import { ApiError, portTools } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { PortForwarding, registerPortTools } from "./forwards.js";
import { ServerForwards, serverAddresses } from "./server-forwards.js";
import { PortTunnels } from "./tunnel.js";

const SPACE = "spc_lab";
const SAM = "usr_sam";
const PRIYA = "usr_priya";
const GUEST_PORT = 8888;
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
const query = (port: number, host = "127.0.0.1") =>
  new Promise<string>((resolve, reject) => {
    const s = connect({ port, host });
    s.setTimeout(2000, () => s.destroy(new Error("TCP query timed out")));
    s.once("error", reject);
    s.once("connect", () => s.write("ping"));
    s.once("data", (data) => {
      resolve(data.toString());
      s.destroy();
    });
  });

describe("server/headless TCP forwarding with the broker and guest tunnel", () => {
  let db: Database;
  let service: Server;
  let servicePort: number;
  let replyOnEnd: boolean;
  let sockets: Set<Socket>;
  let fw: PortForwarding;
  let worker: ServerForwards;
  let registry: ToolRegistry;
  let running: boolean;
  let lanSharing: boolean;
  let facts: FakeFacts;
  let hostPort: number;
  const call = async <T = { forward: portTools.PortForwardOut; lan: portTools.LanStatus }>(
    tool: string,
    input: unknown = {},
    who = session(SAM),
  ) => (await registry.call({ tool, input, space: SPACE, principal: who })) as T;

  beforeEach(async () => {
    db = Database.openMemory("space");
    sockets = new Set();
    replyOnEnd = false;
    service = createServer({ allowHalfOpen: true }, (s) => {
      let request = "";
      sockets.add(s);
      s.on("error", () => s.destroy());
      s.on("close", () => sockets.delete(s));
      s.on("data", (d) => {
        if (replyOnEnd) request += d.toString();
        else s.write(`space says ${d}`);
      });
      s.on("end", () => s.end(replyOnEnd ? `reply:${request}` : ""));
    });
    await new Promise<void>((r) => service.listen(0, "127.0.0.1", r));
    servicePort = (service.address() as { port: number }).port;
    hostPort = await freePort();
    running = true;
    lanSharing = true;
    facts = new FakeFacts()
      .person(SAM, "member")
      .person(PRIYA, "member")
      .space(SPACE)
      .member(SAM, SPACE, "member")
      .member(PRIYA, SPACE, "viewer");
    const broker = new Broker(facts);
    fw = new PortForwarding({
      db: () => db,
      onHost: () => false,
      listPorts: async () => [],
      jobTitle: () => undefined,
      spacesOf: () => [{ id: SPACE, name: "Lab" }],
      lanSharing: () => lanSharing,
      publish: () => {},
    });
    const tunnels = new PortTunnels({
      auth: { authenticate: async () => null },
      trustedProxies: () => [],
      mayForward: (p, s) => broker.decide(p, portTools.portsForward, s, {}).allowed,
      hasForward: (p, s, port) => fw.mayTunnel(s, p, port),
      homedHere: () => true,
      onHost: () => false,
      running: () => running,
      forwarder: { expose: async () => ({ hostPort: servicePort, close: async () => {} }) },
    });
    worker = new ServerForwards({
      name: "lab-server",
      requests: () => fw.serverRequests([SPACE]),
      reach: (p, s, port) => tunnels.reach(session(p), s, port),
      changed: () => {},
    });
    fw.server = worker;
    registry = new ToolRegistry(
      broker,
      new MemoryAudit(),
      Object.values(portTools).filter(
        (t) => typeof t === "object" && t !== null && "exposure" in t,
      ) as ConstructorParameters<typeof ToolRegistry>[2],
    );
    registerPortTools(registry, { forwarding: fw });
  });
  afterEach(async () => {
    await worker?.stop();
    for (const s of sockets) s.destroy();
    await new Promise((r) => service.close(r));
    db.close();
  });

  it("binds loopback without a desktop, reports the real endpoint and removes it on stop", async () => {
    const out = await call("ports.forward", { port: GUEST_PORT, localPort: hostPort });
    expect(out.forward).toMatchObject({
      host: "server",
      device: null,
      allowLan: false,
      boundPort: hostPort,
      execution: {
        state: "listening",
        host: "lab-server",
        bindAddress: "127.0.0.1",
        port: hostPort,
        url: `http://127.0.0.1:${hostPort}`,
        error: null,
      },
    });
    expect(await query(hostPort)).toBe("space says ping");
    expect(await call("ports.list")).toMatchObject({ forwards: [out.forward] });
    await call("ports.stop", { port: GUEST_PORT });
    await expect(query(hostPort)).rejects.toThrow();
  });

  it("waits for forwarding approval and separate LAN approval, moves to the host LAN and takes it back", async () => {
    const made = await call(
      "ports.forward",
      { port: GUEST_PORT, localPort: hostPort, allowLan: true },
      jobToken(SAM, SPACE, "job_dev"),
    );
    expect(made.forward.execution?.state).toBe("pending");
    await expect(query(hostPort)).rejects.toThrow();
    await call("ports.confirm", { port: GUEST_PORT, allow: true });
    expect(await query(hostPort)).toBe("space says ping");
    const address = serverAddresses().find((a) => !portTools.isLoopback(a));
    // This integration runs on the VM's actual private LAN interface, with real TCP sockets.
    expect(address, "test host needs a private LAN interface").toBeDefined();
    const shared = await call("ports.confirm", { port: GUEST_PORT, share: true, allow: true });
    expect(shared.forward).toMatchObject({
      allowLan: true,
      execution: { state: "listening", bindAddress: address },
    });
    expect(shared.forward.lan.state).toBe("shared");
    expect(await query(hostPort, address)).toBe("space says ping");
    await expect(query(hostPort)).rejects.toThrow();
    const local = await call("ports.forward", { port: GUEST_PORT, allowLan: false });
    expect(local.forward.execution?.bindAddress).toBe("127.0.0.1");
    await expect(query(hostPort, address)).rejects.toThrow();
    expect(await query(hostPort)).toBe("space says ping");
  });

  it("reports port conflicts and unreachable services without a fake listening endpoint, then recovers", async () => {
    const conflict = await call("ports.forward", { port: GUEST_PORT, localPort: servicePort });
    expect(conflict.forward.execution).toMatchObject({
      state: "failed",
      port: null,
      url: null,
      error: expect.stringContaining("in use"),
    });
    await call("ports.forward", { port: GUEST_PORT, localPort: hostPort });
    running = false;
    await worker.sync();
    expect(fw.forwards(SPACE, SAM)[0]?.execution).toMatchObject({ state: "disconnected", port: null });
    await expect(query(hostPort)).rejects.toThrow();
    running = true;
    await worker.sync();
    expect(await query(hostPort)).toBe("space says ping");
    for (const s of sockets) s.destroy();
    await new Promise((r) => service.close(r));
    await worker.sync();
    expect(fw.forwards(SPACE, SAM)[0]?.execution).toMatchObject({
      state: "failed",
      error: expect.stringContaining("Start its service"),
    });
  });

  it("enforces isolation, rejects public binds, and closes on policy and access revocation", async () => {
    await expect(call("ports.forward", { port: GUEST_PORT }, session(PRIYA))).rejects.toMatchObject({
      code: "forbidden",
    });
    await call("ports.forward", { port: GUEST_PORT, localPort: hostPort });
    expect(fw.forwards(SPACE, PRIYA)).toEqual([]);
    expect(fw.forwards("spc_other", PRIYA)).toEqual([]);
    const bad = await call("ports.forward", { port: GUEST_PORT, allowLan: true, bindAddress: "203.0.113.5" });
    expect(bad.forward.execution).toMatchObject({
      state: "failed",
      url: null,
      error: expect.stringContaining("Public and wildcard"),
    });
    const loopback = await call("ports.forward", {
      port: GUEST_PORT,
      allowLan: true,
      bindAddress: "127.0.0.1",
    });
    expect(loopback.forward.execution).toMatchObject({ state: "failed", url: null });
    expect(loopback.forward.lan.state).toBe("failed");
    const address = serverAddresses().find((a) => !portTools.isLoopback(a));
    await call("ports.forward", { port: GUEST_PORT, allowLan: true, bindAddress: address });
    lanSharing = false;
    await worker.sync();
    await expect(query(hostPort, address)).rejects.toThrow();
    expect(await query(hostPort)).toBe("space says ping");
    await expect(call("ports.forward", { port: GUEST_PORT, allowLan: true })).rejects.toBeInstanceOf(
      ApiError,
    );
    facts.member(SAM, SPACE, "viewer");
    await worker.sync();
    await expect(query(hostPort)).rejects.toThrow();
    expect(fw.forwards(SPACE, SAM)[0]?.execution?.state).toBe("failed");
  });

  it("keeps users and spaces separate and closes established connections when stopped", async () => {
    await call("ports.forward", { port: GUEST_PORT, localPort: hostPort });
    facts.member(PRIYA, SPACE, "member");
    const conflicting = await call(
      "ports.forward",
      { port: GUEST_PORT, localPort: hostPort },
      session(PRIYA),
    );
    expect(conflicting.forward.execution).toMatchObject({
      state: "failed",
      error: expect.stringContaining("in use"),
    });
    expect(await query(hostPort)).toBe("space says ping");
    const client = connect({ host: "127.0.0.1", port: hostPort });
    client.on("error", () => {});
    await new Promise<void>((r) => client.once("connect", () => r()));
    const ended = new Promise<void>((r) => client.once("close", () => r()));
    await call("ports.stop", { port: GUEST_PORT });
    await ended;
    expect(fw.forwards(SPACE, PRIYA)).toHaveLength(1);
    await expect(call("ports.forward", { port: GUEST_PORT }, session("usr_outside"))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("preserves TCP half-close so EOF-delimited requests can receive their response", async () => {
    replyOnEnd = true;
    await call("ports.forward", { port: GUEST_PORT, localPort: hostPort });
    const reply = await new Promise<string>((resolve, reject) => {
      const client = connect({ host: "127.0.0.1", port: hostPort });
      let response = "";
      client.setTimeout(2000, () => client.destroy(new Error("EOF response timed out")));
      client.once("connect", () => client.end("ping"));
      client.on("data", (data) => {
        response += data.toString();
      });
      client.once("error", reject);
      client.once("end", () => resolve(response));
    });
    expect(reply).toBe("reply:ping");
  });

  it("stops only the selected host when desktop and server forwards coexist", async () => {
    await call("ports.forward", { port: GUEST_PORT, device: "desktop-sam" });
    await call("ports.forward", { port: GUEST_PORT, localPort: hostPort, host: "server" });
    expect(fw.forwards(SPACE, SAM)).toHaveLength(2);
    await call("ports.stop", { port: GUEST_PORT, host: "server" });
    expect(fw.forwards(SPACE, SAM)).toMatchObject([{ device: "desktop-sam" }]);
    await expect(query(hostPort)).rejects.toThrow();
    expect(fw.mayTunnel(SPACE, SAM, GUEST_PORT)).toBe(true);
  });

  it("does not confuse a healthy relay with an unreachable guest service", async () => {
    await worker.stop();
    worker = new ServerForwards({
      name: "lab-server",
      requests: () => fw.serverRequests([SPACE]),
      reach: async () => servicePort,
      probe: async () => false,
      changed: () => {},
    });
    fw.server = worker;
    const result = await call("ports.forward", { port: GUEST_PORT, localPort: hostPort });
    expect(result.forward.execution).toMatchObject({
      state: "failed",
      port: null,
      url: null,
      error: expect.stringContaining("Bind its service to 0.0.0.0"),
    });
    await expect(query(hostPort)).rejects.toThrow();
  });

  it("drops old unclaimed transient v2 forwards on restart, while keeping pending requests", () => {
    const legacy = {
      spaceId: SPACE,
      port: GUEST_PORT,
      localPort: hostPort,
      boundPort: null,
      keep: false,
      allowLan: false,
      bindAddress: null,
      lanRequest: null,
      listenAddress: null,
      lanError: null,
      device: null,
      status: "active",
      requestedBy: { type: "person" },
      createdAt: "2026-11-06T10:00:00Z",
    };
    db.run("insert into space_settings (key, value) values (?, ?)", [
      "port_forwards",
      JSON.stringify({
        [SAM]: {
          forwards: [legacy, { ...legacy, port: GUEST_PORT + 1, status: "pending" }],
          settings: {},
        },
      }),
    ]);
    fw.restoreServer([SPACE]);
    expect(fw.forwards(SPACE, SAM)).toMatchObject([
      { port: GUEST_PORT + 1, host: "server", status: "pending" },
    ]);
  });

  it("restores only kept server forwards and never reuses persisted readiness after a process restart", async () => {
    await call("ports.forward", { port: GUEST_PORT, localPort: hostPort, keep: true });
    const other = await freePort();
    await call("ports.forward", { port: GUEST_PORT + 1, localPort: other });
    await worker.stop();
    await expect(query(hostPort)).rejects.toThrow();
    worker = new ServerForwards({
      name: "lab-server",
      requests: () => fw.serverRequests([SPACE]),
      reach: async () => servicePort,
      changed: () => {},
    });
    fw.server = worker;
    fw.restoreServer([SPACE]);
    expect(fw.forwards(SPACE, SAM)).toHaveLength(1);
    expect(fw.forwards(SPACE, SAM)[0]?.execution).toMatchObject({ state: "binding", port: null });
    await worker.sync();
    expect(await query(hostPort)).toBe("space says ping");
    await expect(query(other)).rejects.toThrow();
  });
});
