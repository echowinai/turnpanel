import { describe, expect, it, vi } from "vitest";
import { SandboxRuntimes } from "./sandbox-runtimes.js";
import type { RuntimeCapabilities, SpaceRuntime, SpaceSpec } from "./types.js";

// space-runtime.md sections 1 and 9: the server holds one runtime for regular spaces, which sends each space to the
// VM runtime or the container runtime by its sandbox.
function fake(name: string, caps: Partial<RuntimeCapabilities>): SpaceRuntime & { ensured: string[] } {
  const ensured: string[] = [];
  return {
    ensured,
    capabilities: () => ({ vms: false, maxVcpus: 4, memoryMiB: 8192, gpu: false, ...caps }),
    ensure: async (s: SpaceSpec) => void ensured.push(s.spaceId),
    start: async () => {},
    stop: async () => {},
    restart: async () => {},
    status: () => (name === "vm" ? "running" : "starting"),
    agent: () => ({}) as never,
    metrics: () => ({ rssBytes: name === "vm" ? 1 : 2, cpuSeconds: 0, diskBytes: 0 }),
    destroy: async () => {},
    on: () => () => {},
  };
}

const spec = (spaceId: string, sandbox?: "vm" | "container"): SpaceSpec => ({
  spaceId,
  vcpus: 1,
  memoryMiB: 512,
  diskGiB: 1,
  imageVersion: "base-test",
  folders: [],
  network: { mode: "offline" },
  ...(sandbox ? { sandbox } : {}),
});

const noVms: RuntimeCapabilities = {
  vms: false,
  reason: "virtual_machine",
  maxVcpus: 4,
  memoryMiB: 8192,
  gpu: false,
};

describe("SandboxRuntimes", () => {
  it("sends each space to the runtime its sandbox names", async () => {
    const vm = fake("vm", { vms: true });
    const container = fake("container", { containers: true, containerLimits: true });
    const r = new SandboxRuntimes(vm, container, () => noVms);
    await r.ensure(spec("spc_a"));
    await r.ensure(spec("spc_b", "container"));
    expect(vm.ensured).toEqual(["spc_a"]);
    expect(container.ensured).toEqual(["spc_b"]);
    expect([r.status("spc_a"), r.status("spc_b"), r.status("spc_unknown")]).toEqual([
      "running",
      "starting",
      "stopped",
    ]);
    expect(r.metrics("spc_b").rssBytes).toBe(2);
    expect(r.capabilities()).toMatchObject({ vms: true, containers: true, containerLimits: true });
  });

  it("asks the machine about VMs when there is no VM runtime, and refuses a sandbox it lacks", async () => {
    const r = new SandboxRuntimes(undefined, fake("container", { containers: true }), () => noVms);
    expect(r.capabilities()).toMatchObject({ vms: false, reason: "virtual_machine", containers: true });
    await expect(r.ensure(spec("spc_a", "vm"))).rejects.toMatchObject({ code: "unavailable" });
  });

  it("uses the recorded sandbox for teardown after a server restart", async () => {
    const vm = fake("vm", { vms: true });
    const container = fake("container", { containers: true });
    const stop = vi.spyOn(container, "stop");
    const destroy = vi.spyOn(container, "destroy");
    const r = new SandboxRuntimes(vm, undefined, () => noVms, { container });
    await r.stop("spc_a", { graceSeconds: 0, sandbox: "container" });
    await r.destroy("spc_a", { keepData: true, sandbox: "container" });
    expect(stop).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    expect(container.ensured).toEqual([]);
    expect(vm.ensured).toEqual([]);
  });

  it("reports the Linux prerequisite when no container runtime is available", () => {
    const r = new SandboxRuntimes(fake("vm", { vms: true }), undefined, () => ({
      ...noVms,
      containerReason: "no_subids",
    }));
    expect(r.capabilities()).toMatchObject({ vms: true, containers: false, containerReason: "no_subids" });
  });
});
