import { type Principal, portTools } from "@turnpanel/api";
import { afterEach, describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import type { GuestPort } from "../runtime/types.js";
import { Database } from "../storage/database.js";
import { apiKey, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { PortForwarding, registerPortTools } from "./forwards.js";

const SPACE = "spc_alpha";
const SAM = "usr_sam";
const PRIYA = "usr_priya";
const VIEWER = "usr_viewer";

const facts = new FakeFacts()
  .person(SAM, "member")
  .person(PRIYA, "member")
  .person(VIEWER, "member")
  .person("usr_outsider", "member")
  .space(SPACE)
  .space("spc_computer", "super")
  .member(SAM, SPACE, "member")
  .member(PRIYA, SPACE, "member")
  .member(VIEWER, SPACE, "viewer");

let db: Database;
afterEach(() => db?.close());

function build(listening: GuestPort[] = [], opts: { lanSharing?: () => boolean } = {}) {
  db = Database.openMemory("space");
  const audit = new MemoryAudit();
  const events: { topic: string; event: unknown }[] = [];
  const stopped: string[] = [];
  const tools = Object.values(portTools).filter(
    (t) => typeof t === "object" && t !== null && "exposure" in t,
  ) as ConstructorParameters<typeof ToolRegistry>[2];
  const registry = new ToolRegistry(new Broker(facts), audit, tools);
  const forwarding = new PortForwarding({
    db: () => db,
    onHost: (id) => id === "spc_computer",
    listPorts: async () => listening,
    jobTitle: (_space, jobId) => (jobId === "job_dev" ? "Start the dev server" : undefined),
    spacesOf: () => [{ id: SPACE, name: "Website" }],
    ...(opts.lanSharing ? { lanSharing: opts.lanSharing } : {}),
    publish: (topic, event) => events.push({ topic, event }),
    now: () => new Date("2026-11-06T10:00:00Z"),
  });
  registerPortTools(registry, {
    forwarding,
    stopped: (space, port, person) => stopped.push(`${space}:${port}:${person}`),
  });
  const call = async <T = Record<string, unknown>>(principal: Principal, tool: string, input: unknown = {}) =>
    (await registry.call({ principal, tool, space: SPACE, input })) as T;
  return { call, audit, events, stopped, forwarding };
}

type Forward = portTools.PortForwardOut;
type Lan = portTools.LanStatus & {
  requested: boolean | null;
  allowLan: boolean;
  bindAddress: string | null;
  listenAddress: string | null;
  device: string | null;
  needsPerson: boolean;
  action: { id: string; params: { port: string } } | null;
};
type ForwardOut = { forward: Forward; needsConfirmation: boolean; previewPath: string; lan: Lan };
type ListOut = {
  onHost: boolean;
  listening: portTools.ListeningPort[];
  forwards: Forward[];
  settings: portTools.PortSettings;
  lanSharing: boolean;
};

describe("port detection", () => {
  it("lists what listens with the program and the job that started it", async () => {
    const { call } = build([
      { port: 3000, proto: "tcp", user: "sam", processName: "python3", pid: 42, jobId: "job_dev" },
      { port: 5432, proto: "tcp", user: "space-runner", processName: "" },
    ]);
    const out = await call<ListOut>(session(SAM), "ports.list");
    expect(out.onHost).toBe(false);
    expect(out.listening).toEqual([
      { port: 3000, processName: "python3", user: "sam", jobId: "job_dev", jobTitle: "Start the dev server" },
      { port: 5432, processName: "Unknown program", user: "space-runner", jobId: null, jobTitle: null },
    ]);
    expect(out.settings).toEqual({ autoForward: false, agentAllowed: false, lanByDefault: false });
    expect(out.lanSharing).toBe(true);
  });
});

describe("forwarding lifecycle", () => {
  it("adds a person's forward, reports the bound port, and stops it, logging both in activity", async () => {
    const { call, audit, events, stopped } = build();
    const made = await call<ForwardOut>(session(SAM), "ports.forward", { port: 3000, device: "laptop" });
    expect(made.needsConfirmation).toBe(false);
    expect(made.previewPath).toBe(`/spaces/${SPACE}/ports/3000/`);
    expect(made.forward).toMatchObject({
      port: 3000,
      localPort: null,
      keep: false,
      allowLan: false,
      bindAddress: null,
      device: "laptop",
      status: "active",
      requestedBy: { type: "person" },
    });
    expect(audit.events.find((e) => e.action === "port.forwarded")).toMatchObject({
      actor: { id: SAM },
      target: { type: "port", id: "3000", space: SPACE },
    });
    expect(events).toContainEqual({
      topic: `space:${SPACE}:ports`,
      event: { type: "forwards.changed", personId: SAM },
    });

    // The device reports where it listens; that changes the record, not the log.
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", boundPort: 3001, keep: true });
    const listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.forwards).toHaveLength(1);
    expect(listed.forwards[0]).toMatchObject({ boundPort: 3001, keep: true });
    expect(audit.actions().filter((a) => a === "port.forwarded")).toHaveLength(1);

    expect(await call(session(SAM), "ports.stop", { port: 3000 })).toEqual({ stopped: 1 });
    expect((await call<ListOut>(session(SAM), "ports.list")).forwards).toEqual([]);
    expect(audit.actions()).toContain("port.forward_stopped");
    expect(stopped).toEqual([`${SPACE}:3000:${SAM}`]);
  });

  it("restores device forwards without claiming server listeners", async () => {
    const { call, forwarding } = build();
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", keep: true });
    await call(session(SAM), "ports.forward", { port: 5432, device: "desktop" });
    await call(session(SAM), "ports.settings", { agentAllowed: true });
    await call(jobToken(SAM, SPACE, "job_dev"), "ports.forward", { port: 8080 });
    const mine = await call<{ forwards: (Forward & { spaceName: string })[] }>(session(SAM), "ports.mine", {
      device: "laptop",
    });
    expect(mine.forwards.map((f) => [f.port, f.device, f.spaceName])).toEqual([[3000, "laptop", "Website"]]);
    // Explicitly choosing a desktop device transfers the agent's server forward.
    await call(session(SAM), "ports.forward", { port: 8080, device: "laptop" });
    expect(forwarding.forwards(SPACE, SAM).filter((f) => f.port === 8080)).toEqual([
      expect.objectContaining({ device: "laptop", status: "active" }),
    ]);
  });

  it("stopping on one device leaves the same port on another", async () => {
    const { call, forwarding } = build();
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop" });
    await call(session(SAM), "ports.forward", { port: 3000, device: "desktop" });
    expect(await call(session(SAM), "ports.stop", { port: 3000, device: "laptop" })).toEqual({ stopped: 1 });
    expect(forwarding.forwards(SPACE, SAM).map((f) => f.device)).toEqual(["desktop"]);
    expect(forwarding.mayTunnel(SPACE, SAM, 3000)).toBe(true);
  });
});

describe("agents", () => {
  it("waits for the person the first time, then forwards without asking", async () => {
    const { call, audit, forwarding } = build();
    const asked = await call<ForwardOut>(jobToken(SAM, SPACE, "job_dev"), "ports.forward", {
      port: 3000,
      allowLan: true,
    });
    expect(asked.needsConfirmation).toBe(true);
    expect(asked.forward).toMatchObject({
      status: "pending",
      device: null,
      // An agent never opens the person's computer to the network.
      allowLan: false,
      requestedBy: { type: "job", jobId: "job_dev" },
    });
    expect(forwarding.mayTunnel(SPACE, SAM, 3000)).toBe(false);
    expect(audit.actions()).not.toContain("port.forwarded");

    const answered = await call<{ forward: Forward }>(session(SAM), "ports.confirm", {
      port: 3000,
      allow: true,
      device: "laptop",
    });
    expect(answered.forward).toMatchObject({ status: "active", device: "laptop" });
    expect(forwarding.mayTunnel(SPACE, SAM, 3000)).toBe(true);
    expect(audit.actions()).toContain("port.forwarded");

    const next = await call<ForwardOut>(jobToken(SAM, SPACE, "job_dev"), "ports.forward", { port: 6006 });
    expect(next.needsConfirmation).toBe(false);
    expect(next.forward.status).toBe("active");

    // Asking for a port the person already forwards gives that forward back, not a second one.
    const again = await call<ForwardOut>(jobToken(SAM, SPACE, "job_dev"), "ports.forward", { port: 3000 });
    expect(again.forward).toMatchObject({ device: "laptop", status: "active" });
    expect(forwarding.forwards(SPACE, SAM).filter((f) => f.port === 3000)).toHaveLength(1);
  });

  it("runs an agent's request on the server when the person approves it from a browser", async () => {
    const { call, forwarding } = build();
    await call(jobToken(SAM, SPACE, "job_dev"), "ports.forward", { port: 3000, host: "device" });
    const answered = await call<{ forward: Forward }>(session(SAM), "ports.confirm", {
      port: 3000,
      allow: true,
      host: "server",
    });
    expect(answered.forward).toMatchObject({ status: "active", device: null, host: "server" });
    expect(forwarding.forwards(SPACE, SAM)).toEqual([
      expect.objectContaining({ port: 3000, host: "server" }),
    ]);
  });

  it("leaves an agent's pending request alone when a device stops the same port", async () => {
    const { call, forwarding } = build();
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop" });
    await call(session(SAM), "ports.stop", { port: 3000, device: "laptop" });
    await call(jobToken(SAM, SPACE), "ports.forward", { port: 3000 });
    await call(session(SAM), "ports.stop", { port: 3000, device: "desktop" });
    expect(forwarding.forwards(SPACE, SAM)).toEqual([expect.objectContaining({ status: "pending" })]);
  });

  it("drops a declined request and keeps asking next time", async () => {
    const { call, forwarding } = build();
    await call(jobToken(SAM, SPACE), "ports.forward", { port: 3000 });
    expect(await call(session(SAM), "ports.confirm", { port: 3000, allow: false })).toEqual({
      forward: null,
    });
    expect(forwarding.forwards(SPACE, SAM)).toEqual([]);
    const again = await call<ForwardOut>(jobToken(SAM, SPACE), "ports.forward", { port: 3000 });
    expect(again.needsConfirmation).toBe(true);
  });

  it("can't answer its own request", async () => {
    const { call } = build();
    await call(jobToken(SAM, SPACE), "ports.forward", { port: 3000 });
    await expect(
      call(jobToken(SAM, SPACE), "ports.confirm", { port: 3000, allow: true }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});

describe("access", () => {
  it("keeps each person's forwards to themselves", async () => {
    const { call, forwarding } = build();
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop" });
    expect((await call<ListOut>(session(PRIYA), "ports.list")).forwards).toEqual([]);
    expect(forwarding.mayTunnel(SPACE, PRIYA, 3000)).toBe(false);
    // Priya stopping "her" port 3000 touches nothing of Sam's.
    expect(await call(session(PRIYA), "ports.stop", { port: 3000 })).toEqual({ stopped: 0 });
    expect(forwarding.mayTunnel(SPACE, SAM, 3000)).toBe(true);
  });

  it("refuses viewers, people outside the space and read-only keys", async () => {
    const { call } = build();
    await expect(call(session(VIEWER), "ports.forward", { port: 3000, device: "d" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(call(session("usr_outsider"), "ports.forward", { port: 3000 })).rejects.toMatchObject({
      code: expect.stringMatching(/forbidden|not_found/),
    });
    await expect(
      call(apiKey(SAM, "read", [SPACE]), "ports.forward", { port: 3000, device: "cli" }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // A viewer may still see what listens.
    expect(await call<ListOut>(session(VIEWER), "ports.list")).toMatchObject({ forwards: [] });
  });

  it("rejects ports outside 1 to 65535", async () => {
    const { call } = build();
    for (const port of [0, 70000, 1.5])
      await expect(call(session(SAM), "ports.forward", { port, device: "d" })).rejects.toMatchObject({
        code: "invalid_input",
      });
  });
});

describe("sharing on the local network", () => {
  it("keeps new forwards on the computer only unless the person shares them", async () => {
    const { call } = build();
    const plain = await call<ForwardOut>(session(SAM), "ports.forward", { port: 3000, device: "laptop" });
    expect(plain.forward).toMatchObject({ allowLan: false, bindAddress: null });
    // An address without sharing means nothing: the forward stays on the computer.
    const ignored = await call<ForwardOut>(session(SAM), "ports.forward", {
      port: 4000,
      device: "laptop",
      bindAddress: "192.168.1.23",
    });
    expect(ignored.forward).toMatchObject({ allowLan: false, bindAddress: null });
    const every = await call<ForwardOut>(session(SAM), "ports.forward", {
      port: 5000,
      device: "laptop",
      allowLan: true,
    });
    expect(every.forward).toMatchObject({ allowLan: true, bindAddress: null });
    const one = await call<ForwardOut>(session(SAM), "ports.forward", {
      port: 6000,
      device: "laptop",
      allowLan: true,
      bindAddress: "fd00::23",
    });
    expect(one.forward).toMatchObject({ allowLan: true, bindAddress: "fd00::23" });
    await expect(
      call(session(SAM), "ports.forward", {
        port: 7000,
        device: "laptop",
        allowLan: true,
        bindAddress: "en0",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("turns sharing on and off on the same forward and logs each change in activity", async () => {
    const { call, audit, forwarding } = build();
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", boundPort: 3000 });
    const shared = await call<ForwardOut>(session(SAM), "ports.forward", {
      port: 3000,
      device: "laptop",
      allowLan: true,
      bindAddress: "192.168.1.23",
    });
    expect(shared.forward).toMatchObject({ allowLan: true, bindAddress: "192.168.1.23", boundPort: 3000 });
    expect(audit.events.find((e) => e.action === "port.lan_shared")).toMatchObject({
      actor: { id: SAM },
      target: { type: "port", id: "3000", space: SPACE },
      details: { port: 3000, allowLan: true, bindAddress: "192.168.1.23" },
    });
    // Moving it to every interface is a change too; reporting the bound port isn't.
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", bindAddress: null });
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", boundPort: 3000 });
    expect(audit.actions().filter((a) => a === "port.lan_shared")).toHaveLength(2);

    const off = await call<ForwardOut>(session(SAM), "ports.forward", {
      port: 3000,
      device: "laptop",
      allowLan: false,
    });
    expect(off.forward).toMatchObject({ allowLan: false, bindAddress: null });
    expect(audit.actions()).toContain("port.lan_unshared");
    // Still one forward, never dropped while it changed.
    expect(forwarding.forwards(SPACE, SAM)).toHaveLength(1);
    expect(audit.actions().filter((a) => a === "port.forwarded")).toHaveLength(1);
  });

  it("never shares an agent's forward, even when it asks", async () => {
    const { call, audit, forwarding } = build();
    await call(session(SAM), "ports.settings", { agentAllowed: true, lanByDefault: true });
    const made = await call<ForwardOut>(jobToken(SAM, SPACE, "job_dev"), "ports.forward", {
      port: 3000,
      allowLan: true,
      bindAddress: "192.168.1.23",
    });
    expect(made.forward).toMatchObject({ status: "active", allowLan: false, bindAddress: null });
    // Nor does an agent change a forward the person shared.
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", allowLan: true });
    await call(jobToken(SAM, SPACE, "job_dev"), "ports.forward", { port: 3000, allowLan: false });
    expect(forwarding.forwards(SPACE, SAM)[0]).toMatchObject({ allowLan: true });
    expect(audit.actions().filter((a) => a === "port.lan_unshared")).toEqual([]);
  });

  it("starts with sharing by default off, and the setting doesn't share anything by itself", async () => {
    const { call } = build();
    const settings = await call<portTools.PortSettings>(session(SAM), "ports.settings", {
      lanByDefault: true,
    });
    expect(settings).toEqual({ autoForward: false, agentAllowed: false, lanByDefault: true });
    const made = await call<ForwardOut>(session(SAM), "ports.forward", { port: 3000, device: "laptop" });
    expect(made.forward.allowLan).toBe(false);
  });

  it("refuses sharing while the organization has turned it off, and reads shared forwards as local", async () => {
    let allowed = true;
    const { call } = build([], { lanSharing: () => allowed });
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", allowLan: true });
    allowed = false;
    const listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.lanSharing).toBe(false);
    expect(listed.forwards[0]).toMatchObject({ allowLan: false, bindAddress: null });
    const mine = await call<{ forwards: Forward[] }>(session(SAM), "ports.mine", { device: "laptop" });
    expect(mine.forwards[0]?.allowLan).toBe(false);
    await expect(
      call(session(SAM), "ports.forward", { port: 4000, device: "laptop", allowLan: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
    // Taking it back to the computer is always allowed.
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", allowLan: false });
    allowed = true;
    expect((await call<ListOut>(session(SAM), "ports.list")).forwards[0]?.allowLan).toBe(false);
  });

  it("reads a forward kept before addresses existed as shared on every interface", async () => {
    const { call } = build();
    db.run("insert into space_settings (key, value) values (?, ?)", [
      "port_forwards",
      JSON.stringify({
        [SAM]: {
          forwards: [
            {
              spaceId: SPACE,
              port: 3000,
              localPort: null,
              boundPort: 3000,
              keep: true,
              allowLan: true,
              device: "laptop",
              status: "active",
              requestedBy: { type: "person" },
              createdAt: "2026-11-06T10:00:00Z",
            },
          ],
          settings: { autoForward: false, agentAllowed: false },
        },
      }),
    ]);
    const listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.forwards[0]).toMatchObject({ allowLan: true, bindAddress: null });
    expect(listed.settings.lanByDefault).toBe(false);
  });

  it("records an agent's request to share instead of dropping it, and says it waits for the person", async () => {
    const { call, audit, forwarding } = build();
    await call(session(SAM), "ports.settings", { agentAllowed: true });
    const job = jobToken(SAM, SPACE, "job_dev");
    const made = await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: true });
    expect(made.forward).toMatchObject({
      status: "active",
      allowLan: false,
      lanRequest: { bindAddress: null, jobId: "job_dev" },
      lan: { state: "requested" },
    });
    expect(made.lan).toMatchObject({
      state: "requested",
      requested: true,
      allowLan: false,
      needsPerson: true,
      device: null,
      action: { id: "ports.open", params: { port: "8888" } },
    });
    expect(made.lan.reason).toMatch(/approve/);
    // Asking again, or after the list showed it, is the same request on the same forward.
    const again = await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: true });
    expect(again.lan.state).toBe("requested");
    expect(forwarding.forwards(SPACE, SAM)).toHaveLength(1);
    // Nothing is shared, so nothing is in activity yet.
    expect(audit.actions()).not.toContain("port.lan_shared");
  });

  it("shares once the person approves, and keeps that choice when the agent forwards again", async () => {
    const { call, audit } = build();
    await call(session(SAM), "ports.settings", { agentAllowed: true });
    const job = jobToken(SAM, SPACE, "job_dev");
    await call(job, "ports.forward", { port: 8888, allowLan: true, bindAddress: "192.168.1.188" });
    // The desktop app takes it up on this computer, listening on loopback still.
    await call(session(SAM), "ports.forward", {
      port: 8888,
      device: "laptop",
      boundPort: 8888,
      listenAddress: "127.0.0.1",
    });
    const approved = await call<{ forward: Forward }>(session(SAM), "ports.confirm", {
      port: 8888,
      allow: true,
      share: true,
    });
    // Approved where the agent asked; the device hasn't moved its listener yet.
    expect(approved.forward).toMatchObject({
      allowLan: true,
      bindAddress: "192.168.1.188",
      lanRequest: null,
      lan: { state: "enabling" },
    });
    expect(audit.events.find((e) => e.action === "port.lan_shared")).toMatchObject({
      details: { port: 8888, allowLan: true, bindAddress: "192.168.1.188", requestedBy: "agent" },
    });
    // The device moves and says where it listens: now it is shared, in the list and to the agent.
    await call(session(SAM), "ports.forward", {
      port: 8888,
      device: "laptop",
      listenAddress: "192.168.1.188",
    });
    const listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.forwards[0]?.lan).toEqual({ state: "shared", reason: null });
    const again = await call<ForwardOut>(job, "ports.forward", { port: 8888 });
    expect(again.lan).toMatchObject({
      state: "shared",
      requested: null,
      allowLan: true,
      bindAddress: "192.168.1.188",
      listenAddress: "192.168.1.188",
      device: "laptop",
      needsPerson: false,
      action: null,
    });
    // Asking to share what is shared already asks nothing; asking to stop doesn't stop it.
    expect((await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: true })).lan.state).toBe(
      "shared",
    );
    const stop = await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: false });
    expect(stop.lan).toMatchObject({ state: "shared", allowLan: true, action: { id: "ports.open" } });
    expect(stop.lan.reason).toMatch(/only they can stop/);
  });

  it("keeps it on the computer when the person declines, and asks afresh after the forward is removed", async () => {
    const { call } = build();
    await call(session(SAM), "ports.settings", { agentAllowed: true });
    const job = jobToken(SAM, SPACE, "job_dev");
    await call(job, "ports.forward", { port: 8888, allowLan: true });
    const declined = await call<{ forward: Forward }>(session(SAM), "ports.confirm", {
      port: 8888,
      allow: false,
      share: true,
    });
    expect(declined.forward).toMatchObject({ allowLan: false, lanRequest: null, lan: { state: "local" } });
    // The forward itself stays.
    expect((await call<ListOut>(session(SAM), "ports.list")).forwards).toHaveLength(1);
    await expect(
      call(session(SAM), "ports.confirm", { port: 8888, allow: true, share: true }),
    ).rejects.toMatchObject({ code: "not_found" });
    // Forwarding again without asking leaves it local; removing it and asking again makes a new request.
    expect((await call<ForwardOut>(job, "ports.forward", { port: 8888 })).lan.state).toBe("local");
    await call(job, "ports.stop", { port: 8888 });
    const retried = await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: true });
    expect(retried.lan).toMatchObject({ state: "requested", needsPerson: true });
  });

  it("asks for sharing and forwarding together when the person hasn't allowed agents yet", async () => {
    const { call } = build();
    const job = jobToken(SAM, SPACE, "job_dev");
    const made = await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: true });
    expect(made.needsConfirmation).toBe(true);
    expect(made.lan).toMatchObject({ state: "requested", needsPerson: true, action: { id: "ports.open" } });
    await call(session(SAM), "ports.confirm", { port: 8888, allow: true, device: "laptop" });
    // Allowing the forward doesn't share it: that is a separate answer.
    const listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.forwards[0]).toMatchObject({
      status: "active",
      allowLan: false,
      lan: { state: "requested" },
    });
  });

  it("answers a job truthfully while the organization has turned sharing off", async () => {
    let allowed = false;
    const { call } = build([], { lanSharing: () => allowed });
    await call(session(SAM), "ports.settings", { agentAllowed: true });
    const job = jobToken(SAM, SPACE, "job_dev");
    const made = await call<ForwardOut>(job, "ports.forward", { port: 8888, allowLan: true });
    expect(made.forward).toMatchObject({ status: "active", allowLan: false, lanRequest: null });
    expect(made.lan).toMatchObject({ state: "unavailable", requested: true, needsPerson: false });
    expect(made.lan.reason).toMatch(/organization has turned off/);
    allowed = true;
    // Nothing was asked while it was off.
    expect((await call<ListOut>(session(SAM), "ports.list")).forwards[0]?.lan.state).toBe("local");
    await call(job, "ports.forward", { port: 8888, allowLan: true });
    allowed = false;
    await expect(
      call(session(SAM), "ports.confirm", { port: 8888, allow: true, share: true }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("reports a device that couldn't listen on the network, and clears it when the person tries again", async () => {
    const { call } = build();
    await call(session(SAM), "ports.forward", {
      port: 3000,
      device: "laptop",
      listenAddress: "127.0.0.1",
    });
    // The person shared it; the port was taken on the network, so the device stayed on loopback and says why.
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", allowLan: true });
    await call(session(SAM), "ports.forward", {
      port: 3000,
      device: "laptop",
      listenAddress: "127.0.0.1",
      lanError: "Port 3000 is taken on the network by another program.",
    });
    let listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.forwards[0]).toMatchObject({
      allowLan: true,
      lan: { state: "failed", reason: "Port 3000 is taken on the network by another program." },
    });
    // Trying again clears it; once the device listens on every interface it is shared.
    await call(session(SAM), "ports.forward", {
      port: 3000,
      device: "laptop",
      allowLan: true,
      listenAddress: "::",
    });
    listed = await call<ListOut>(session(SAM), "ports.list");
    expect(listed.forwards[0]?.lan).toEqual({ state: "shared", reason: null });
    // Turned off, it reads as being taken back until the device listens on loopback again.
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", allowLan: false });
    expect((await call<ListOut>(session(SAM), "ports.list")).forwards[0]?.lan.state).toBe("disabling");
    await call(session(SAM), "ports.forward", { port: 3000, device: "laptop", listenAddress: "127.0.0.1" });
    expect((await call<ListOut>(session(SAM), "ports.list")).forwards[0]?.lan.state).toBe("local");
  });
});

describe("lanStatus", () => {
  const base: Parameters<typeof portTools.lanStatus>[0] = {
    port: 3000,
    allowLan: false,
    bindAddress: null,
    lanRequest: null,
    listenAddress: null,
    lanError: null,
    device: "laptop",
  };
  it("reads every state from the stored choice and what the device reported", () => {
    const s = (f: Partial<typeof base>, allowed = true) =>
      portTools.lanStatus({ ...base, ...f }, allowed).state;
    expect(s({})).toBe("local");
    expect(s({ lanRequest: { bindAddress: null, jobId: null, at: "" } })).toBe("requested");
    expect(s({ allowLan: true, device: null })).toBe("enabling");
    expect(s({ allowLan: true, listenAddress: "127.0.0.1" })).toBe("enabling");
    // A device that doesn't report where it listens (an older app, the CLI) listened before recording it.
    expect(s({ allowLan: true })).toBe("shared");
    expect(s({ allowLan: true, listenAddress: "0.0.0.0" })).toBe("shared");
    expect(s({ allowLan: true, bindAddress: "10.0.0.5", listenAddress: "::" })).toBe("enabling");
    expect(s({ allowLan: true, bindAddress: "10.0.0.5", listenAddress: "10.0.0.5" })).toBe("shared");
    expect(s({ listenAddress: "::" })).toBe("disabling");
    expect(s({ allowLan: true, lanError: "taken" })).toBe("failed");
    expect(s({ allowLan: true }, false)).toBe("unavailable");
    expect(s({ allowLan: true, listenAddress: "::" }, false)).toBe("disabling");
    expect(s({}, false)).toBe("local");
  });
});
