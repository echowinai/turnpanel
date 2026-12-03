import { TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { registerSpaceTools } from "./tools.js";

// space-runtime.md section 4: a space's VM gets the node's GPU by default where the node's libkrun has the GPU
// device, and only a workspace admin may change that.
function build(nodeHasGpu: boolean) {
  const resources: Record<string, unknown> = { vcpus: 1, memoryMiB: 1024, diskGiB: 1 };
  const restarts: string[] = [];
  const facts = new FakeFacts()
    .person("usr_ada", "admin")
    .person("usr_sam", "member")
    .space("spc_a")
    .member("usr_sam", "spc_a", "admin");
  const record = () => ({ id: "spc_a", name: "Alpha", kind: "regular", homeNodeId: "node_1", resources });
  const registry = new ToolRegistry(new Broker(facts), new MemoryAudit(), TOOLS);
  registerSpaceTools(registry, {
    store: {
      all: () => [],
      get: () => record(),
      update: (_id: string, patch: { resources: Record<string, unknown> }) => {
        Object.assign(resources, patch.resources);
        return record();
      },
    } as never,
    broker: new Broker(facts),
    lifecycle: {
      status: () => "running",
      restart: async (_s: unknown, reason: string) => {
        restarts.push(reason);
      },
    } as never,
    localNodeId: "node_1",
    nodeName: () => "Main",
    canRun: () => true,
    canUseGpu: () => nodeHasGpu,
    workspaceRole: (p) => facts.workspaceRole(p),
  });
  const set = (who: string, input: Record<string, unknown>) =>
    registry.call({ principal: session(who), tool: "space.resources.set", input, space: "spc_a" });
  return { set, resources, restarts };
}

describe("space.resources.set and the GPU", () => {
  it("lets an organization admin turn off the GPU a space has by default, applied by a restart", async () => {
    const t = build(true);
    await t.set("usr_ada", { gpu: false });
    expect(t.resources.gpu).toBe(false);
    expect(t.restarts).toEqual(["resources"]);
  });

  it("refuses a space admin who is not an organization admin, but lets them change the rest", async () => {
    const t = build(true);
    await expect(t.set("usr_sam", { gpu: false })).rejects.toMatchObject({ code: "forbidden" });
    expect(t.resources.gpu).toBeUndefined();
    // Sending what the space already has (the default, on), is not a change.
    await t.set("usr_sam", { vcpus: 2, gpu: true });
    expect(t.resources.vcpus).toBe(2);
  });

  it("refuses the GPU on a node whose libkrun has no GPU device", async () => {
    const t = build(false);
    await expect(t.set("usr_ada", { gpu: true })).rejects.toMatchObject({ code: "conflict" });
    expect(t.restarts).toEqual([]);
  });
});
