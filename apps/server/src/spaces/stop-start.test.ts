import { TOOLS } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { FakeFacts, MemoryAudit, session } from "../testing/fakes.js";
import { registerSpaceTools } from "./tools.js";

function build(kind: "regular" | "super" = "regular") {
  let status = "running";
  const calls: string[] = [];
  const facts = new FakeFacts()
    .person("usr_sam", "member")
    .person("usr_priya", "member")
    .space("spc_a")
    .member("usr_sam", "spc_a", "admin")
    .member("usr_priya", "spc_a", "member");
  const audit = new MemoryAudit();
  const registry = new ToolRegistry(new Broker(facts), audit, TOOLS);
  registerSpaceTools(registry, {
    store: {
      all: () => [],
      get: (id: string) => ({ id, name: "Alpha", kind, homeNodeId: "node_1", resources: {} }),
    } as never,
    broker: new Broker(facts),
    lifecycle: {
      status: () => status,
      takeDown: async (_s: unknown, reason: string) => {
        calls.push(`down:${reason}`);
        status = "stopped";
      },
      bringUp: async () => {
        calls.push("up");
        status = "running";
      },
    } as never,
    localNodeId: "node_1",
    nodeName: () => "Main",
    canRun: () => true,
    canUseGpu: () => false,
    workspaceRole: (p) => facts.workspaceRole(p),
  });
  const call = (who: string, tool: string) =>
    registry.call({ principal: session(who), tool, input: {}, space: "spc_a" });
  return { call, calls, audit };
}

describe("space.stop and space.start", () => {
  it("stops a running space, starts it again and records both", async () => {
    const t = build();
    await t.call("usr_sam", "space.stop");
    await t.call("usr_sam", "space.start");
    await t.call("usr_sam", "space.start");
    expect(t.calls).toEqual(["down:stop", "up"]);
    expect(t.audit.actions().filter((a) => a.startsWith("space."))).toEqual([
      "space.stopped",
      "space.started",
    ]);
  });

  it("is for space admins only", async () => {
    const t = build();
    await expect(t.call("usr_priya", "space.stop")).rejects.toMatchObject({ code: "forbidden" });
    expect(t.calls).toEqual([]);
  });

  it("refuses the Super Space, which has no VM", async () => {
    const t = build("super");
    await expect(t.call("usr_sam", "space.stop")).rejects.toMatchObject({ code: "conflict" });
  });
});
