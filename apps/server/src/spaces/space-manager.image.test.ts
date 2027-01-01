import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@turnpanel/api";
import { describe, expect, it, vi } from "vitest";
import { Harness } from "../identity/harness.js";
import { NO_BASE_IMAGE, type RestartReason, type SpaceRuntime, type SpaceSpec } from "../runtime/types.js";
import { Hub } from "../stream/hub.js";
import { MemoryAudit } from "../testing/fakes.js";
import { SpaceManager } from "./space-manager.js";
import { SpaceStore } from "./space-store.js";

/** The manager's image updates and deletion against a runtime that records what it was asked. */

function setup(
  opts: { recorded?: string | null; current?: string | null; moving?: boolean; nodeGpu?: boolean } = {},
) {
  const db = new Harness().db;
  const t = "2030-01-01T00:00:00Z";
  db.run("delete from spaces where kind = 'regular'");
  db.run(
    "insert into spaces (id, name, kind, home_node_id, resources, network_policy, image_version, created_at) values ('spc_a', 'Alpha', 'regular', 'node_a', ?, ?, ?, ?)",
    [
      JSON.stringify({ vcpus: 1, memoryMiB: 1024, diskGiB: 20 }),
      JSON.stringify({ mode: "open", extraPorts: [] }),
      opts.recorded === undefined ? "base-2026.10.1" : opts.recorded,
      t,
    ],
  );
  const store = new SpaceStore(db);
  const ensured: SpaceSpec[] = [];
  const calls: string[] = [];
  let failRestartOn: string | undefined;
  const runtime = {
    ensure: async (spec: SpaceSpec) => void ensured.push(spec),
    start: async () => void calls.push("start"),
    stop: async () => void calls.push("stop"),
    restart: async (_id: string, reason: RestartReason) => {
      calls.push(`restart:${reason}`);
      if (failRestartOn && ensured.at(-1)?.imageVersion === failRestartOn)
        throw new Error("the new image doesn't boot");
    },
    status: () => "running",
    destroy: async (_id: string, o: { keepData: boolean }) => void calls.push(`destroy:${o.keepData}`),
    on: () => () => undefined,
    capabilities: () => ({ vms: true, maxVcpus: 4, memoryMiB: 8192, gpu: opts.nodeGpu ?? false }),
  } as unknown as SpaceRuntime;
  const dataDir = mkdtempSync(join(tmpdir(), "tp-mgr-"));
  const audit = new MemoryAudit();
  const cleanupLog = vi.fn();
  const manager = new SpaceManager({
    movingFromHere: () => Boolean(opts.moving),
    dataDir,
    store,
    contexts: () =>
      ({
        openIds: () => ["spc_a"],
        get: () => ({ jobs: { interruptAll: async () => void calls.push("interrupt") } }),
        release: async () => undefined,
      }) as never,
    hub: new Hub(),
    audit: audit as never,
    localNodeId: "node_a",
    runtime,
    imageVersion: () => (opts.current === undefined ? "base-2026.10.1" : opts.current),
    hostLauncher: {} as never,
    guestLauncher: () => ({}) as never,
    folders: () => [{ hostPath: "/tmp/x", mountName: "x", readOnly: true }],
    cleanupLog,
    beforeDelete: async () => {
      calls.push("beforeDelete");
      return [];
    },
  });
  return {
    db,
    store,
    manager,
    runtime,
    ensured,
    calls,
    audit,
    cleanupLog,
    dataDir,
    failOn: (v: string) => (failRestartOn = v),
  };
}

describe("the image a space boots", () => {
  it("records nothing while this computer has no image yet", async () => {
    const s = setup({ recorded: null, current: null });
    await s.manager.bringUp(s.store.require("spc_a"));
    expect(s.ensured.at(-1)).toMatchObject({ imageVersion: NO_BASE_IMAGE });
    expect(s.store.require("spc_a").imageVersion).toBeNull();
  });

  it("gives the VM the GPU by default where the node can, unless the space turned it off", async () => {
    const on = setup({ nodeGpu: true });
    await on.manager.bringUp(on.store.require("spc_a"));
    expect(on.ensured.at(-1)).toMatchObject({ gpu: true });
    const none = setup({ nodeGpu: false });
    await none.manager.bringUp(none.store.require("spc_a"));
    expect(none.ensured.at(-1)).toMatchObject({ gpu: false });
    const off = setup({ nodeGpu: true });
    off.store.update("spc_a", { resources: { vcpus: 1, memoryMiB: 1024, diskGiB: 20, gpu: false } });
    await off.manager.bringUp(off.store.require("spc_a"));
    expect(off.ensured.at(-1)).toMatchObject({ gpu: false });
  });

  it("treats the dev placeholder older servers recorded as no image, and records the real one", async () => {
    const s = setup({ recorded: "dev", current: "base-2026.10.5" });
    await s.manager.bringUp(s.store.require("spc_a"));
    expect(s.ensured.at(-1)).toMatchObject({ imageVersion: "base-2026.10.5" });
    expect(s.store.require("spc_a").imageVersion).toBe("base-2026.10.5");
  });
});

describe("updating a space's base image", () => {
  it("restarts the VM on the new image and records the version", async () => {
    const s = setup();
    const space = s.store.require("spc_a");
    const result = await s.manager.updateImage(space, "base-2026.11.1");
    expect(result).toEqual({ imageVersion: "base-2026.11.1", previous: "base-2026.10.1", rolledBack: false });
    expect(s.store.require("spc_a").imageVersion).toBe("base-2026.11.1");
    expect(s.ensured.at(-1)).toMatchObject({ imageVersion: "base-2026.11.1" });
    expect(s.calls).toContain("restart:image_update");
    expect(s.audit.events.at(-1)).toMatchObject({ action: "image.updated", outcome: "success" });
  });

  it("goes back to the previous image when the new one doesn't boot", async () => {
    const s = setup();
    s.failOn("base-2026.11.1");
    const result = await s.manager.updateImage(s.store.require("spc_a"), "base-2026.11.1");
    expect(result).toEqual({ imageVersion: "base-2026.10.1", previous: "base-2026.10.1", rolledBack: true });
    expect(s.store.require("spc_a").imageVersion).toBe("base-2026.10.1");
    expect(s.ensured.at(-1)).toMatchObject({ imageVersion: "base-2026.10.1" });
    expect(s.audit.events.at(-1)).toMatchObject({ action: "image.updated", outcome: "failure" });
  });

  it("does nothing when the space is already on that image", async () => {
    const s = setup();
    const result = await s.manager.updateImage(s.store.require("spc_a"), "base-2026.10.1");
    expect(result.rolledBack).toBe(false);
    expect(s.calls).toEqual([]);
  });

  it("passes the shared folders to the runtime every time it is ensured", async () => {
    const s = setup();
    await s.manager.updateImage(s.store.require("spc_a"), "base-2026.11.1");
    expect(s.ensured.at(-1)?.folders).toEqual([{ hostPath: "/tmp/x", mountName: "x", readOnly: true }]);
  });
});

describe("a space with no prepared runtime", () => {
  it("stops without provisioning, saves a resize for next start, and prepares an explicit restart", async () => {
    const s = setup();
    s.runtime.status = () => "stopped";
    const space = s.store.require("spc_a");
    await s.manager.takeDown(space, "stop");
    await s.manager.restart(space, "resources");
    expect(s.ensured).toEqual([]);
    await s.manager.restart(space, "admin");
    expect(s.ensured.map((spec) => spec.spaceId)).toEqual([space.id]);
    expect(s.calls).toContain("restart:requested");
  });
});

describe("deleting a space", () => {
  it("closes sessions before the VM and removes the data and record only once", async () => {
    const s = setup();
    const space = s.store.require("spc_a");
    const dir = join(s.dataDir, "spaces", space.id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "space.db"), "x");
    expect(await Promise.all([s.manager.destroy(space), s.manager.destroy(space)])).toEqual([[], []]);
    expect(await s.manager.destroy(space)).toEqual([]);
    expect(s.calls).toEqual(["interrupt", "beforeDelete", "destroy:false"]);
    expect(s.ensured).toEqual([]);
    expect(existsSync(dir)).toBe(false);
    expect(s.store.get(space.id)).toBeUndefined();
  });

  it("keeps the record and data when sandbox teardown fails, then finishes on retry", async () => {
    const s = setup();
    const space = s.store.require("spc_a");
    const dir = join(s.dataDir, "spaces", space.id);
    const mount = join(dir, "run");
    mkdirSync(mount, { recursive: true });
    writeFileSync(join(dir, "space.db"), "x");
    s.runtime.destroy = async () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY", path: mount });
    };
    s.runtime.removeData = async () => {
      s.calls.push("removeData");
    };
    await expect(s.manager.destroy(space)).rejects.toMatchObject({
      message: expect.stringContaining(
        `Couldn't stop the space's sandbox at ${mount}. Ask the home node administrator to stop processes using this path and unmount`,
      ),
    });
    expect(s.store.get(space.id)).toBeDefined();
    expect(existsSync(join(dir, "space.db"))).toBe(true);
    expect(s.calls).not.toContain("removeData");
    s.runtime.destroy = async () => {};
    expect(await s.manager.destroy(space)).toEqual([]);
    expect(s.calls).toContain("removeData");
    expect(s.store.get(space.id)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("keeps the space listed when data is partly removed and finishes on retry", async () => {
    const s = setup();
    const space = s.store.require("spc_a");
    const dir = join(s.dataDir, "spaces", space.id);
    const path = join(dir, "folder", "guest-files");
    mkdirSync(path, { recursive: true });
    const db = join(dir, "space.db");
    writeFileSync(db, "x");
    s.runtime.removeData = async (id, sandbox, scope) => {
      expect([id, sandbox, scope]).toEqual([space.id, space.sandbox, "space"]);
      const { unlink } = await import("node:fs/promises");
      await unlink(db);
      throw Object.assign(new Error("denied"), { code: "EPERM", path });
    };
    await expect(s.manager.destroy(space)).rejects.toMatchObject({
      message: expect.stringContaining(
        `Couldn't remove the space's data at ${path}. Ask the home node administrator to check ownership, permissions and immutable flags`,
      ),
    });
    expect(s.cleanupLog).toHaveBeenCalledWith(
      expect.stringContaining(path),
      expect.objectContaining({ path }),
    );
    expect(s.store.get(space.id)).toBeDefined();
    expect(existsSync(db)).toBe(false);
    expect(existsSync(path)).toBe(true);
    s.runtime.removeData = async () => {};
    expect(await s.manager.destroy(space)).toEqual([]);
    expect(s.store.get(space.id)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("sweeps orphaned runtime files, preserving other files and known or unrelated directories", async () => {
    const s = setup();
    const orphan = newId("space");
    const root = join(s.dataDir, "spaces");
    const known = newId("space");
    s.db.run("update spaces set id = ? where id = 'spc_a'", [known]);
    for (const id of [orphan, known, "unrelated"]) mkdirSync(join(root, id, "run"), { recursive: true });
    writeFileSync(join(root, orphan, "space.db"), "x");
    s.runtime.destroy = async (id, opts) => {
      s.calls.push(`${id}:${opts.sandbox}`);
      const { rm } = await import("node:fs/promises");
      await rm(join(root, id, "run"), { recursive: true, force: true });
    };
    await s.manager.sweepOrphans();
    expect(s.calls).toEqual(["beforeDelete", `${orphan}:vm`]);
    expect(existsSync(join(root, orphan, "space.db"))).toBe(true);
    expect(existsSync(join(root, known, "run"))).toBe(true);
    expect(existsSync(join(root, "unrelated", "run"))).toBe(true);
  });
});

describe("a space that couldn't start because there was no image yet", () => {
  function waiting() {
    const s = setup({ recorded: null, current: null });
    const runtime = (s.manager as unknown as { deps: { runtime: SpaceRuntime } }).deps.runtime;
    let image: string | null = null;
    let status = "stopped";
    Object.assign(runtime, {
      status: () => status,
      start: async () => {
        if (!image) throw new Error("This computer doesn't have the base image spaces run on yet.");
        status = "running";
        s.calls.push("start");
      },
      stop: async () => {
        status = "stopped";
        s.calls.push("stop");
      },
    });
    return { ...s, arrive: () => (image = "base-2026.10.10"), status: () => status };
  }

  it("starts once the image is there", async () => {
    const s = waiting();
    await s.manager.startAll();
    expect(s.status()).toBe("stopped");
    s.arrive();
    await s.manager.retryFailedStarts();
    expect(s.status()).toBe("running");
  });

  it("is made anyway when it is new, and starts once the image is there", async () => {
    const s = waiting();
    await s.manager.bringUp(s.store.require("spc_a"), { waitForBaseImage: true });
    expect(s.status()).toBe("stopped");
    s.arrive();
    await s.manager.retryFailedStarts();
    expect(s.status()).toBe("running");
  });

  it("waits when started by hand, starts the download, and says it is waiting", async () => {
    const s = waiting();
    let asked = 0;
    (s.manager as unknown as { deps: { needImage: () => void } }).deps.needImage = () => {
      asked += 1;
    };
    // Resume before the image is here: no error telling anyone to download it by hand.
    await expect(s.manager.bringUp(s.store.require("spc_a"))).resolves.toBeUndefined();
    expect(asked).toBe(1);
    expect(s.manager.waitingForImage("spc_a")).toBe(true);
    s.arrive();
    await s.manager.retryFailedStarts();
    expect(s.status()).toBe("running");
    expect(s.manager.waitingForImage("spc_a")).toBe(false);
  });

  it("still fails for another reason, and when asked not to wait", async () => {
    const s = waiting();
    await expect(s.manager.bringUp(s.store.require("spc_a"), { waitForBaseImage: false })).rejects.toThrow(
      /base image/,
    );
    s.arrive();
    (s.manager as unknown as { deps: { imageVersion: () => string } }).deps.imageVersion = () =>
      "base-2026.10.10";
    const runtime = (s.manager as unknown as { deps: { runtime: SpaceRuntime } }).deps.runtime;
    Object.assign(runtime, { start: async () => Promise.reject(new Error("the VM didn't boot")) });
    await expect(s.manager.bringUp(s.store.require("spc_a"))).rejects.toThrow(/didn't boot/);
    expect(s.manager.waitingForImage("spc_a")).toBe(false);
  });

  it("waits for an image a space records that this computer doesn't have", async () => {
    const s = setup();
    const runtime = (s.manager as unknown as { deps: { runtime: SpaceRuntime } }).deps.runtime;
    Object.assign(runtime, {
      start: async () => Promise.reject(new Error("The base image base-2026.10.1 is not on this computer")),
    });
    (s.manager as unknown as { deps: { hasImage: (v: string) => boolean } }).deps.hasImage = () => false;
    await s.manager.bringUp(s.store.require("spc_a"));
    expect(s.manager.waitingForImage("spc_a")).toBe(true);
  });

  it("stays stopped when someone stopped it in the meantime", async () => {
    const s = waiting();
    await s.manager.startAll();
    await s.manager.takeDown(s.store.require("spc_a"), "stop");
    s.arrive();
    await s.manager.retryFailedStarts();
    expect(s.status()).toBe("stopped");
    expect(s.calls).not.toContain("start");
  });
});

it("does not boot the stopped source of a resumed move", async () => {
  const { manager, store, ensured, runtime } = setup({ moving: true });
  vi.spyOn(runtime, "status").mockReturnValue("stopped");
  await manager.startAll();
  expect(ensured).toHaveLength(0);
  await expect(manager.bringUp(store.require("spc_a"))).rejects.toMatchObject({ code: "conflict" });
});
