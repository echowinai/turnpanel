import { type SpaceVmStatus, spaceRuntimeEvent } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import type { GuestEvent, RuntimeEvent, SpaceRuntime } from "../runtime/types.js";
import { Hub } from "../stream/hub.js";
import { SpaceManager } from "./space-manager.js";

describe("space runtime readings", () => {
  it("runs harness upkeep only when the VM launcher is available, including after a restart", async () => {
    let listener: (event: Extract<RuntimeEvent, { kind: "status" }>) => void = () => {};
    let current: SpaceVmStatus = "stopped";
    const space = { id: "spc_alpha", name: "Sample space", kind: "regular" };
    const launcher = {};
    const upkeep = vi.fn(async () => {
      expect(manager.launcher(space.id)).toBe(launcher);
    });
    const runtime = {
      on: (kind: string, handler: typeof listener) => {
        if (kind === "status") listener = handler;
        return () => {};
      },
      status: () => current,
      agent: () => ({ onEvent: () => () => {} }),
    } as unknown as SpaceRuntime;
    const manager = new SpaceManager({
      dataDir: "/tmp/turnpanel-test",
      store: { get: () => space, require: () => space } as never,
      contexts: () => ({}) as never,
      hub: new Hub(),
      audit: {} as never,
      localNodeId: "node_alpha",
      runtime,
      imageVersion: () => "test",
      hostLauncher: {} as never,
      guestLauncher: () => launcher as never,
      hooks: { afterRunning: upkeep },
    });
    const status = (next: SpaceVmStatus) => {
      const previous = current;
      current = next;
      listener({ kind: "status", spaceId: space.id, status: next, previous });
    };
    status("starting");
    expect(upkeep).not.toHaveBeenCalled();
    status("running");
    expect(upkeep).toHaveBeenCalledExactlyOnceWith(space);
    await upkeep.mock.results[0]?.value;
    status("restarting");
    expect(upkeep).toHaveBeenCalledTimes(1);
    status("running");
    expect(upkeep).toHaveBeenCalledTimes(2);
    await upkeep.mock.results[1]?.value;
    manager.close();
  });

  it.each(["container", "vm"])("streams disk and folder usage for a %s", (sandbox) => {
    const statusListeners = new Set<(event: Extract<RuntimeEvent, { kind: "status" }>) => void>();
    const guestListeners = new Set<(event: GuestEvent) => void>();
    const runtime = {
      on: (kind: string, listener: (event: Extract<RuntimeEvent, { kind: "status" }>) => void) => {
        if (kind === "status") statusListeners.add(listener);
        return () => statusListeners.delete(listener);
      },
      metrics: () => ({ diskBytes: 8 * 2 ** 30 }),
      agent: () => ({
        onEvent: (listener: (event: GuestEvent) => void) => {
          guestListeners.add(listener);
          return () => guestListeners.delete(listener);
        },
      }),
    } as unknown as SpaceRuntime;
    const specs = {
      processor: "Fixture processor",
      architecture: "arm64",
      hostCores: 12,
      os: "Fixture Linux",
      kernel: "6.8",
      gpus: [],
    };
    const hub = new Hub();
    const events: unknown[] = [];
    hub.subscribe("space:spc_alpha:runtime", (event) => events.push(spaceRuntimeEvent.parse(event)));
    const manager = new SpaceManager({
      hostCores: 12,
      dataDir: "/tmp/turnpanel-test",
      store: { get: () => ({ sandbox, resources: { diskGiB: 4 } }) } as never,
      contexts: () => ({}) as never,
      hub,
      audit: {} as never,
      localNodeId: "node_alpha",
      runtime,
      imageVersion: () => "test",
      hostLauncher: {} as never,
      guestLauncher: () => ({}) as never,
    });
    const status = (next: SpaceVmStatus, previous: SpaceVmStatus) => {
      for (const listener of statusListeners)
        listener({ kind: "status", spaceId: "spc_alpha", status: next, previous });
    };

    status("running", "starting");
    expect(guestListeners.size).toBe(1);
    for (const listener of guestListeners)
      listener({
        event: "system.metrics",
        data: {
          specs: { ...specs, hostCores: 2 },
          cpu: { cores: 2, percent: 12.5 },
          memory: { used: 512 * 2 ** 20, total: 1024 * 2 ** 20 },
          disk: { used: 2 * 2 ** 30, total: 20 * 2 ** 30 },
          uptime: 5,
          load: [0, 0, 0],
        },
      });
    expect(events.at(-1)).toEqual({
      status: "running",
      metrics: {
        specs,
        cpuCores: 2,
        cpuPercent: 12.5,
        memoryUsedMiB: 512,
        memoryTotalMiB: 1024,
        ...(sandbox === "container" ? { containerDiskBytes: 8 * 2 ** 30 } : {}),
        diskUsedGiB: 2,
        diskTotalGiB: 20,
      },
    });

    // A guest that counts the kernel's out-of-memory kills passes them on; an older one leaves them out (above).
    for (const listener of guestListeners)
      listener({
        event: "system.metrics",
        data: {
          cpu: { cores: 2, percent: 1 },
          memory: { used: 1000 * 2 ** 20, total: 1024 * 2 ** 20 },
          disk: { used: 2 * 2 ** 30, total: 20 * 2 ** 30 },
          uptime: 9,
          load: [0, 0, 0],
          oomKills: 3,
        },
      });
    expect(events.at(-1)).toMatchObject({ metrics: { oomKills: 3, memoryUsedMiB: 1000 } });

    for (const listener of guestListeners)
      listener({ event: "ports.changed", data: { ports: [{ port: 3000, processName: "sample-app" }] } });
    expect(events.at(-1)).toEqual({
      status: "running",
      ports: [{ port: 3000, processName: "sample-app" }],
    });

    status("stopped", "running");
    expect(guestListeners.size).toBe(0);
    manager.close();
    expect(statusListeners.size).toBe(0);
  });
});
