import { expect, it, vi } from "vitest";
import type { ToolRegistry } from "../registry/registry.js";
import { registerAgentTools } from "./tools.js";

it("includes the current space's collected machine and keeps orientation available when the guest is down", async () => {
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
  const machine = vi.fn().mockResolvedValue({
    cpuCores: 4,
    memoryBytes: 8192,
    diskBytes: 16384,
    type: "container",
    imageVersion: "fixture",
    specs: {
      processor: "Fixture CPU",
      architecture: "arm64",
      hostCores: 12,
      os: "Fixture Linux",
      kernel: "6.8",
      gpus: [],
    },
  });
  const registry = {
    implement: (tool: { name: string }, handler: (input: unknown, ctx: unknown) => Promise<unknown>) =>
      handlers.set(tool.name, handler),
    visibleTo: () => [],
  };
  registerAgentTools(registry as unknown as ToolRegistry, {
    spaceName: () => "Fixture space",
    personName: () => "Sam Rivera",
    jobHarness: () => "codex",
    instructions: () => [],
    pinnedMemories: () => [],
    machine,
  });
  const context = handlers.get("context.get");
  if (!context) throw new Error("Missing context.get");
  const ctx = { spaceId: "spc_fixture", principal: { personId: "usr_sam" } };
  expect(await context({}, ctx)).toMatchObject({
    machine: { cpuCores: 4, specs: { processor: "Fixture CPU" } },
  });
  expect(machine).toHaveBeenCalledWith("spc_fixture");
  machine.mockRejectedValue(new Error("Guest disconnected"));
  expect(await context({}, ctx)).toMatchObject({ space: { id: "spc_fixture" }, machine: undefined });
});
