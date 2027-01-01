import { TOOLS } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { registerSpaceTools } from "./tools.js";

// space-runtime.md section 9.1: a regular space runs in a VM or, on a Linux node of TurnPanel Server, in a container,
// chosen when it is made, and a container has no GPU.
function build(node: { vm: boolean; container: boolean }, host = true) {
  const made: Record<string, unknown>[] = [];
  const facts = new FakeFacts().person("usr_ada", "admin").space("spc_new");
  const record = () => ({
    id: "spc_new",
    name: "Reports",
    kind: "regular",
    sandbox: made.at(-1)?.sandbox ?? "vm",
    homeNodeId: "node_1",
    resources: { vcpus: 1, memoryMiB: 1024, diskGiB: 1 },
    networkPolicy: { mode: "open", extraPorts: [] },
    imageVersion: null,
    createdAt: "2026-10-31T00:00:00.000Z",
    createdBy: "usr_ada",
    archivedAt: null,
    icon: null,
  });
  const remoteStatuses = vi.fn(
    async (_node: string, _ids: string[]) => new Map([["spc_new", "running" as const]]),
  );
  const registry = new ToolRegistry(new Broker(facts), new MemoryAudit(), TOOLS);
  registerSpaceTools(registry, {
    store: {
      all: () => [{ ...record(), homeNodeId: "node_2", sandbox: "container" }],
      get: () => record(),
      create: (input: Record<string, unknown>) => {
        made.push(input);
        return record();
      },
    } as never,
    broker: new Broker(facts),
    lifecycle: { status: () => "stopped", bringUp: async () => {} } as never,
    localNodeId: "node_1",
    remoteStatuses,
    nodeName: () => "cloud-1",
    canRun: (_id, sandbox) => node[sandbox],
    canUseGpu: () => true,
    workspaceRole: (p) => facts.workspaceRole(p),
    hostAccess: () => host,
  });
  const create = (input: Record<string, unknown>) =>
    registry.call({
      principal: session("usr_ada"),
      tool: "spaces.create",
      input: { name: "Reports", ...input },
    });
  const list = () => registry.call({ principal: session("usr_ada"), tool: "spaces.list", input: {} });
  return { create, made, list, remoteStatuses };
}

it("reports the container home’s status and keeps the directory readable on link failure", async () => {
  const { list, remoteStatuses } = build({ vm: true, container: false });
  await expect(list()).resolves.toMatchObject({ items: [{ status: "running" }] });
  expect(remoteStatuses).toHaveBeenCalledWith("node_2", ["spc_new"]);
  remoteStatuses.mockRejectedValueOnce(new Error("Disconnected"));
  await expect(list()).resolves.toMatchObject({ items: [{ status: "unavailable" }] });
  await expect(list()).resolves.toMatchObject({ items: [{ status: "running" }] });
});

describe("creating a container space", () => {
  it("makes one on a node with containers, and says what it is", async () => {
    const t = build({ vm: false, container: true });
    const space = (await t.create({ runtime: "container" })) as { sandbox: string };
    expect(t.made[0]).toMatchObject({ kind: "regular", sandbox: "container" });
    expect(space.sandbox).toBe("container");
  });

  it("points a VM request at containers on a node that has only those", async () => {
    const t = build({ vm: false, container: true });
    await expect(t.create({ runtime: "vm" })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Make a container space"),
    });
  });

  it("refuses a container on a node without them, and the GPU in a container", async () => {
    await expect(
      build({ vm: true, container: false }).create({ runtime: "container" }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const both = build({ vm: true, container: true });
    await expect(both.create({ runtime: "container", resources: { gpu: true } })).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("no GPU"),
    });
    expect(both.made).toEqual([]);
  });
});

describe("a new space with no runtime given", () => {
  it("is a container where the node can run one", async () => {
    const t = build({ vm: true, container: true });
    const space = (await t.create({})) as { sandbox: string };
    expect(t.made[0]).toMatchObject({ kind: "regular", sandbox: "container" });
    expect(space.sandbox).toBe("container");
  });

  it("is a VM where the node has no containers", async () => {
    const t = build({ vm: true, container: false });
    await t.create({});
    expect(t.made[0]).toMatchObject({ kind: "regular", sandbox: "vm" });
  });

  it("is a VM when it asks for the GPU", async () => {
    const t = build({ vm: true, container: true });
    await t.create({ resources: { gpu: true } });
    expect(t.made[0]).toMatchObject({ kind: "regular", sandbox: "vm" });
  });

  it("is refused in the VM's words where the node can run neither", async () => {
    const t = build({ vm: false, container: false });
    await expect(t.create({})).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("can't run space VMs"),
    });
  });
});

describe("creating a space where the deployment closes the host (host_access off)", () => {
  it("refuses a local space, even confirmed, and makes nothing", async () => {
    const t = build({ vm: false, container: true }, false);
    await expect(t.create({ runtime: "host", hostRisksAccepted: true })).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(t.made).toHaveLength(0);
  });

  it("still makes a container, and one is what a space gets by default", async () => {
    const t = build({ vm: false, container: true }, false);
    await t.create({});
    expect(t.made[0]).toMatchObject({ kind: "regular", sandbox: "container" });
  });

  it("doesn't suggest a local space when the node has no sandbox", async () => {
    const t = build({ vm: false, container: false }, false);
    const err = await t.create({}).catch((e: Error) => e);
    expect(err).toMatchObject({ code: "conflict" });
    expect((err as Error).message).not.toMatch(/local space/);
  });
});
