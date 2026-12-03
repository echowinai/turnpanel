import { type SpaceResources, TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import type { SpaceRuntime, SpaceSpec } from "../runtime/types.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { checkResources, limitsOf, type NodeCapacity, resolveResources } from "./resources.js";
import { SpaceManager } from "./space-manager.js";
import type { SpaceRecord } from "./space-store.js";
import { registerSpaceTools } from "./tools.js";

// space-runtime.md section 4: a space is made with a preset or exact CPU, memory and disk, never more than its node
// has, and can be resized later (the disk only grows).
const HOST: NodeCapacity = { cpus: 8, memoryMiB: 32768, diskTotalGiB: 500, diskFreeGiB: 200 };
const STANDARD: SpaceResources = { vcpus: 2, memoryMiB: 2048, diskGiB: 20 };

describe("resolving and checking resources", () => {
  it("applies the preset, then the values given, in cores and GB over the stored units", () => {
    expect(resolveResources(STANDARD, STANDARD, {})).toEqual(STANDARD);
    expect(resolveResources(STANDARD, STANDARD, { preset: "large" })).toEqual({
      vcpus: 4,
      memoryMiB: 8192,
      diskGiB: 50,
    });
    expect(resolveResources(STANDARD, STANDARD, { preset: "small", cpu: 3 })).toEqual({
      vcpus: 3,
      memoryMiB: 1024,
      diskGiB: 10,
    });
    expect(resolveResources(STANDARD, STANDARD, { memoryGb: 6, memoryMiB: 512, diskGiB: 40 })).toEqual({
      vcpus: 2,
      memoryMiB: 6144,
      diskGiB: 40,
    });
  });

  it("keeps the host's reserve out of what one space may have", () => {
    expect(limitsOf(HOST)).toEqual({ vcpus: 8, memoryMiB: 28672, diskGiB: 500 });
    // 4 GiB or 10%, whichever is larger: 10% of 64 GiB is 6.4 GiB.
    expect(limitsOf({ ...HOST, memoryMiB: 65536 }).memoryMiB).toBe(58368);
    // A small machine can still make the smallest space.
    expect(limitsOf({ ...HOST, memoryMiB: 4096 }).memoryMiB).toBe(1024);
  });

  it("refuses more than the node has, naming every value and the most it can give", () => {
    expect(() => checkResources({ vcpus: 8, memoryMiB: 28672, diskGiB: 500 }, HOST, "studio")).not.toThrow();
    let message = "";
    try {
      checkResources({ vcpus: 16, memoryMiB: 32768, diskGiB: 900 }, HOST, "studio");
    } catch (err) {
      expect(err).toMatchObject({ code: "invalid_input" });
      message = (err as Error).message;
    }
    expect(message).toContain("studio can't give this space that");
    expect(message).toContain("16 CPU is more than its 8 cores");
    expect(message).toContain("pick 28 GB or less");
    expect(message).toContain("a 900 GB disk is larger than its 500 GB disk");
  });
});

function build(
  opts: {
    host?: NodeCapacity | null;
    others?: Partial<SpaceRecord>[];
    sandbox?: "vm" | "container";
    resources?: SpaceResources;
  } = {},
) {
  const made: Record<string, unknown>[] = [];
  const restarts: string[] = [];
  const facts = new FakeFacts()
    .person("usr_ada", "admin")
    .person("usr_sam", "member")
    .space("spc_new")
    .member("usr_sam", "spc_new", "admin");
  let resources: SpaceResources = opts.resources ?? { vcpus: 2, memoryMiB: 2048, diskGiB: 20 };
  const record = () => ({
    id: "spc_new",
    name: "Reports",
    kind: "regular",
    sandbox: made.at(-1)?.sandbox ?? opts.sandbox ?? "vm",
    homeNodeId: "node_1",
    resources,
    networkPolicy: { mode: "open", extraPorts: [] },
    imageVersion: null,
    createdAt: "2026-10-31T00:00:00.000Z",
    createdBy: "usr_ada",
    archivedAt: null,
    icon: null,
  });
  const registry = new ToolRegistry(new Broker(facts), new MemoryAudit(), TOOLS);
  registerSpaceTools(registry, {
    store: {
      all: () => [record(), ...(opts.others ?? [])],
      get: () => record(),
      create: (input: Record<string, unknown>) => {
        made.push(input);
        resources = input.resources as SpaceResources;
        return record();
      },
      update: (_id: string, patch: { resources: SpaceResources }) => {
        resources = patch.resources;
        return record();
      },
    } as never,
    broker: new Broker(facts),
    lifecycle: {
      status: () => "running",
      bringUp: async () => {},
      restart: async (_s: unknown, reason: string) => {
        restarts.push(reason);
      },
    } as never,
    localNodeId: "node_1",
    nodeName: () => "studio",
    canRun: () => true,
    canUseGpu: () => false,
    workspaceRole: (p) => facts.workspaceRole(p),
    capacity: () => (opts.host === undefined ? HOST : opts.host),
  });
  const create = (input: Record<string, unknown>) =>
    registry.call({
      principal: session("usr_ada"),
      tool: "spaces.create",
      input: { name: "Reports", ...input },
    });
  const set = (input: Record<string, unknown>, who = "usr_sam") =>
    registry.call({ principal: session(who), tool: "space.resources.set", input, space: "spc_new" });
  const capacity = (input: Record<string, unknown> = {}) =>
    registry.call({ principal: session("usr_sam"), tool: "spaces.capacity", input }) as Promise<{
      presets: { id: string; vcpus: number; memoryMiB: number; diskGiB: number }[];
      given: { spaces: number; vcpus: number; memoryMiB: number };
      free: { vcpus: number; memoryMiB: number } | null;
      limits: { vcpus: number; memoryMiB: number; diskGiB: number } | null;
    }>;
  return { create, set, capacity, made, restarts, current: () => resources };
}

describe("spaces.create with resources", () => {
  it.each(["container", "vm"])("makes a %s with the Large preset or exact values", async (runtime) => {
    const large = build();
    await large.create({ runtime, preset: "large" });
    expect(large.made[0]).toMatchObject({
      sandbox: runtime,
      resources: { vcpus: 4, memoryMiB: 8192, diskGiB: 50 },
    });

    const custom = build();
    await custom.create({ runtime, cpu: 6, memoryGb: 12, diskGb: 100 });
    expect(custom.made[0]).toMatchObject({ resources: { vcpus: 6, memoryMiB: 12288, diskGiB: 100 } });
  });

  it("gives the node's default without any, and checks nothing then", async () => {
    const t = build({ host: { ...HOST, cpus: 1, memoryMiB: 2048 } });
    await t.create({ runtime: "vm" });
    // Sized from the node: below 32 GiB of memory, 1 vCPU and 1 GiB.
    expect(t.made[0]).toMatchObject({ resources: { vcpus: 1, memoryMiB: 1024, diskGiB: 20 } });
    expect((t.made[0] as { resources: SpaceResources }).resources.capped).toBeUndefined();
  });

  it("makes a container uncapped unless it is given a CPU or memory size", async () => {
    const t = build({ host: { ...HOST, cpus: 1, memoryMiB: 2048 } });
    await t.create({ runtime: "container", diskGb: 40 });
    // What it would be capped at is a container's larger default: 2 vCPU and 4 GiB below 32 GiB.
    expect(t.made[0]).toMatchObject({ resources: { vcpus: 2, memoryMiB: 4096, diskGiB: 40, capped: false } });
    const sized = build();
    await sized.create({ runtime: "container", cpu: 6 });
    expect((sized.made[0] as { resources: SpaceResources }).resources.capped).toBeUndefined();
    const big = build();
    await big.create({ runtime: "container" });
    expect(big.made[0]).toMatchObject({ resources: { vcpus: 4, memoryMiB: 8192, capped: false } });
    await expect(build().create({ runtime: "vm", resources: { capped: false } })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("refuses more than the node has, with a clear message, and makes nothing", async () => {
    const t = build();
    await expect(t.create({ runtime: "vm", cpu: 12 })).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("12 CPU is more than its 8 cores"),
    });
    await expect(
      t.create({ runtime: "container", resources: { memoryMiB: 64 * 1024 } }),
    ).rejects.toMatchObject({
      code: "invalid_input",
      // A container's memory is a ceiling, so it may have all 32 GB of the machine's, without the host's reserve.
      message: expect.stringContaining("64 GB of memory is more than its 32 GB"),
    });
    await expect(
      t.create({ runtime: "container", resources: { memoryMiB: 32 * 1024 } }),
    ).resolves.toBeDefined();
    expect(t.made).toHaveLength(1);
  });

  it("checks nothing where the node's machine isn't known", async () => {
    const t = build({ host: null });
    await t.create({ runtime: "vm", cpu: 32 });
    expect(t.made[0]).toMatchObject({ resources: { vcpus: 32 } });
  });

  it("refuses resources for a local space, which uses the computer directly", async () => {
    await expect(
      build().create({ runtime: "host", hostRisksAccepted: true, preset: "large" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("spaces.capacity", () => {
  it("says what the node has, what its other spaces have and what is left", async () => {
    const t = build({
      others: [
        {
          id: "spc_b",
          kind: "regular",
          homeNodeId: "node_1",
          resources: { vcpus: 4, memoryMiB: 8192, diskGiB: 20 },
        },
        {
          id: "spc_c",
          kind: "local",
          homeNodeId: "node_1",
          resources: { vcpus: 8, memoryMiB: 8192, diskGiB: 20 },
        },
        {
          id: "spc_d",
          kind: "regular",
          homeNodeId: "node_2",
          resources: { vcpus: 8, memoryMiB: 8192, diskGiB: 20 },
        },
      ],
    });
    const cap = await t.capacity({ spaceId: "spc_new" });
    expect(cap.given).toEqual({ spaces: 1, vcpus: 4, memoryMiB: 8192 });
    // vCPUs up to twice the cores; memory less the 4 GiB reserve.
    expect(cap.free).toEqual({ vcpus: 12, memoryMiB: 32768 - 4096 - 8192 });
    expect(cap.limits).toEqual({ vcpus: 8, memoryMiB: 28672, diskGiB: 500 });
    expect(cap.presets.map((p) => [p.id, p.vcpus, p.memoryMiB, p.diskGiB])).toEqual([
      ["small", 1, 1024, 10],
      ["standard", 2, 2048, 20],
      ["large", 4, 8192, 50],
    ]);
    // Without leaving it out, the space being resized counts too.
    expect((await t.capacity()).given.spaces).toBe(2);
  });

  it("counts no memory for containers and nothing for uncapped ones, and sizes for the sandbox asked", async () => {
    const t = build({
      others: [
        {
          id: "spc_b",
          kind: "regular",
          sandbox: "container",
          homeNodeId: "node_1",
          resources: { vcpus: 4, memoryMiB: 8192, diskGiB: 20 },
        },
        {
          id: "spc_c",
          kind: "regular",
          sandbox: "container",
          homeNodeId: "node_1",
          resources: { vcpus: 8, memoryMiB: 16384, diskGiB: 20, capped: false },
        },
      ],
    });
    const cap = (await t.capacity({ spaceId: "spc_new", sandbox: "container" })) as Awaited<
      ReturnType<typeof t.capacity>
    > & { sandbox: string };
    expect(cap.given).toEqual({ spaces: 2, vcpus: 4, memoryMiB: 0 });
    // The space being resized is a VM, so it is sized as one whatever is asked.
    expect(cap.sandbox).toBe("vm");
    const fresh = (await t.capacity({ sandbox: "container" })) as typeof cap;
    expect(fresh.sandbox).toBe("container");
    // A container may be capped at all of the machine's memory; its Standard is larger.
    expect(fresh.limits).toEqual({ vcpus: 8, memoryMiB: 32768, diskGiB: 500 });
    expect(fresh.presets.find((p) => p.id === "standard")).toMatchObject({ vcpus: 4, memoryMiB: 8192 });
  });
});

describe("space.resources.set", () => {
  it("resizes by preset or by value and restarts the space to apply it", async () => {
    const t = build();
    await t.set({ preset: "large" });
    expect(t.current()).toEqual({ vcpus: 4, memoryMiB: 8192, diskGiB: 50 });
    await t.set({ cpu: 6, memoryGb: 16 });
    expect(t.current()).toEqual({ vcpus: 6, memoryMiB: 16384, diskGiB: 50 });
    expect(t.restarts).toEqual(["resources", "resources"]);
  });

  it("refuses a smaller disk and more than the node has, changing nothing", async () => {
    const t = build();
    await expect(t.set({ diskGb: 10 })).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("can grow but not shrink"),
    });
    await expect(t.set({ memoryGb: 31 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(t.current()).toEqual({ vcpus: 2, memoryMiB: 2048, diskGiB: 20 });
    expect(t.restarts).toEqual([]);
  });

  it("uncaps a container and caps it again, keeping its size for then", async () => {
    const t = build({ sandbox: "container", resources: { vcpus: 2, memoryMiB: 2048, diskGiB: 20 } });
    await t.set({ capped: false });
    expect(t.current()).toEqual({ vcpus: 2, memoryMiB: 2048, diskGiB: 20, capped: false });
    // A bigger disk leaves it uncapped; a CPU or memory size caps it.
    await t.set({ diskGb: 30 });
    expect(t.current()).toMatchObject({ diskGiB: 30, capped: false });
    await t.set({ memoryGb: 16 });
    expect(t.current()).toEqual({ vcpus: 2, memoryMiB: 16384, diskGiB: 30 });
    await t.set({ capped: false });
    await t.set({ capped: true });
    expect(t.current().capped).toBeUndefined();
    // An uncapped container may be made bigger than the machine: it is checked only when it is capped.
    await expect(t.set({ capped: true, cpu: 16 })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("refuses to uncap a VM", async () => {
    const t = build();
    await expect(t.set({ capped: false })).rejects.toMatchObject({ code: "invalid_input" });
    expect(t.restarts).toEqual([]);
  });

  it("lets a space larger than its machine now change what doesn't grow", async () => {
    const t = build({ host: { ...HOST, cpus: 1 } });
    await expect(t.set({ cpu: 2, diskGb: 30 })).resolves.toBeDefined();
    expect(t.current()).toMatchObject({ vcpus: 2, diskGiB: 30 });
  });
});

describe("passing resources to the runtime", () => {
  it.each(["vm", "container"] as const)("gives a %s the space's CPU, memory and disk", async (sandbox) => {
    const specs: SpaceSpec[] = [];
    const runtime = {
      on: () => () => {},
      ensure: async (spec: SpaceSpec) => {
        specs.push(spec);
      },
      start: async () => {},
      capabilities: () => ({ gpu: false }),
    } as unknown as SpaceRuntime;
    const manager = new SpaceManager({
      dataDir: "/tmp/turnpanel-test",
      store: { get: () => space, setImageVersion: () => {} } as never,
      contexts: () => ({}) as never,
      hub: { publish: () => {} } as never,
      audit: {} as never,
      localNodeId: "node_1",
      runtime,
      imageVersion: () => "base-test",
      hostLauncher: {} as never,
      guestLauncher: () => ({}) as never,
    });
    const space = {
      id: "spc_new",
      name: "Reports",
      kind: "regular",
      sandbox,
      homeNodeId: "node_1",
      resources: { vcpus: 4, memoryMiB: 8192, diskGiB: 50 },
      networkPolicy: { mode: "open", extraPorts: [] },
      imageVersion: "base-test",
    } as unknown as SpaceRecord;
    await manager.bringUp(space);
    expect(specs[0]).toMatchObject({ sandbox, vcpus: 4, memoryMiB: 8192, diskGiB: 50 });
    expect(specs[0]?.capped).toBeUndefined();
    manager.close();
  });

  it.each([
    ["container", false],
    ["vm", undefined],
  ] as const)("passes an uncapped %s on as %s", async (sandbox, capped) => {
    const specs: SpaceSpec[] = [];
    const manager = new SpaceManager({
      dataDir: "/tmp/turnpanel-test",
      store: { get: () => space, setImageVersion: () => {} } as never,
      contexts: () => ({}) as never,
      hub: { publish: () => {} } as never,
      audit: {} as never,
      localNodeId: "node_1",
      runtime: {
        on: () => () => {},
        ensure: async (spec: SpaceSpec) => {
          specs.push(spec);
        },
        start: async () => {},
        capabilities: () => ({ gpu: false }),
      } as unknown as SpaceRuntime,
      imageVersion: () => "base-test",
      hostLauncher: {} as never,
      guestLauncher: () => ({}) as never,
    });
    const space = {
      id: "spc_new",
      name: "Reports",
      kind: "regular",
      sandbox,
      homeNodeId: "node_1",
      resources: { vcpus: 4, memoryMiB: 8192, diskGiB: 50, capped: false },
      networkPolicy: { mode: "open", extraPorts: [] },
      imageVersion: "base-test",
    } as unknown as SpaceRecord;
    await manager.bringUp(space);
    expect(specs[0]?.capped).toBe(capped);
    manager.close();
  });
});
