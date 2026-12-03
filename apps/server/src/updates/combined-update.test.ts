import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { UpdateStatus } from "./apply.js";
import { blocksAutomaticImageDownloads, CombinedUpdate, type CombinedUpdateDeps } from "./combined-update.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), "tp-combined-"));
  dirs.push(dataDir);
  const calls: string[] = [];
  let imageVersion = "base-2030.1.1";
  let running = true;
  let installer: UpdateStatus | null = null;
  const deps: CombinedUpdateDeps = {
    dataDir,
    version: "2.0.0",
    imagePin: "base-2030.1.1",
    manifest: async () => ({ version: "2.1.0", baseImage: "base-2030.1.2", assets: {} }),
    install: async (version) => {
      calls.push(`server:${version}`);
    },
    installerStatus: async () => installer,
    inspect: () => ({ imageVersion, running }),
    download: async (version) => {
      calls.push(`download:${version}`);
    },
    apply: async (_space, version) => {
      calls.push(`apply:${version}`);
      imageVersion = version;
      running = true;
    },
  };
  return {
    deps,
    calls,
    make: () => new CombinedUpdate(deps),
    installed: (state: UpdateStatus["state"] = "done") => {
      deps.version = "2.1.0";
      deps.imagePin = "base-2030.1.2";
      installer = { version: "2.1.0", state, message: "Installer failed", at: new Date().toISOString() };
    },
    stop: () => {
      running = false;
    },
  };
}

describe("one combined update run", () => {
  it("waits for successful installation and the new server, survives restart, then downloads, applies and confirms", async () => {
    const s = await setup();
    const first = s.make();
    const run = await first.start("spc_supabase");
    await first.resume();
    expect(s.calls).toEqual(["server:2.1.0"]);
    s.installed("installing");
    await s.make().resume();
    expect(s.calls).toEqual(["server:2.1.0"]);
    s.installed();
    const restarted = s.make();
    await restarted.resume();
    expect(s.calls).toEqual(["server:2.1.0", "download:base-2030.1.2", "apply:base-2030.1.2"]);
    expect(await restarted.status()).toMatchObject({
      id: run.id,
      state: "done",
      version: "2.1.0",
      imageVersion: "base-2030.1.2",
    });
    await restarted.resume();
    expect(s.calls).toHaveLength(3);
  });

  it("handles a delayed image on the same product version without reinstalling the server", async () => {
    const s = await setup();
    s.installed();
    s.deps.download = async () => {
      throw new Error("Image release not available yet");
    };
    const flow = s.make();
    await flow.start("spc_supabase");
    await flow.resume();
    expect(await flow.status()).toMatchObject({
      state: "failed",
      message: "Image release not available yet",
    });
    expect(s.calls).toEqual([]);
    s.deps.download = async (v) => {
      s.calls.push(`download:${v}`);
    };
    await flow.start("spc_supabase");
    await flow.resume();
    expect(s.calls).toEqual(["download:base-2030.1.2", "apply:base-2030.1.2"]);
    expect((await flow.status())?.state).toBe("done");
  });

  it.each(["failed", "pin mismatch"])("stops before image download after %s", async (failure) => {
    const s = await setup();
    const flow = s.make();
    await flow.start("spc_supabase");
    s.installed(failure === "failed" ? "failed" : "done");
    if (failure === "pin mismatch") s.deps.imagePin = "base-2030.1.99";
    await flow.resume();
    expect((await flow.status())?.state).toBe("failed");
    expect(s.calls).toEqual(["server:2.1.0"]);
  });

  it("restores and confirms the previous image when applying fails", async () => {
    const s = await setup();
    s.installed();
    const apply = s.deps.apply;
    s.deps.apply = async (id, version) => {
      if (version === "base-2030.1.2") throw new Error("Guest boot failed");
      return apply(id, version);
    };
    const flow = s.make();
    await flow.start("spc_supabase");
    await flow.resume();
    expect(await flow.status()).toMatchObject({
      state: "failed",
      message: expect.stringContaining("restored base-2030.1.1"),
    });
    expect(s.deps.inspect("spc_supabase")).toEqual({ imageVersion: "base-2030.1.1", running: true });
  });

  it("does not claim success when a space never starts and reports a failed rollback", async () => {
    const s = await setup();
    s.installed();
    s.deps.apply = async () => {
      s.stop();
    };
    const flow = s.make();
    await flow.start("spc_supabase");
    await flow.resume();
    expect(await flow.status()).toMatchObject({
      state: "failed",
      message: expect.stringContaining("Rollback needs attention"),
    });
  });

  it("rejects concurrent triggers and prevents another run replacing the tracked update", async () => {
    const s = await setup();
    const flow = s.make();
    const attempts = await Promise.allSettled([flow.start("spc_supabase"), flow.start("spc_other")]);
    expect(attempts.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await expect(flow.start("spc_other")).rejects.toThrow("already running");
  });

  it("rejects an invalid target or missing release pin before installing anything", async () => {
    const s = await setup();
    s.deps.inspect = () => {
      throw new Error("Choose a regular local space");
    };
    await expect(s.make().start("spc_host")).rejects.toThrow("regular local");
    s.deps.inspect = () => ({ imageVersion: "base-2030.1.1", running: true });
    s.deps.manifest = async () => ({ version: "2.1.0", assets: {} });
    await expect(s.make().start("spc_supabase")).rejects.toThrow("no valid base image pin");
    expect(s.calls).toEqual([]);
  });
});

describe("combined update recovery", () => {
  it("resumes the persisted apply step without downloading or installing again", async () => {
    const s = await setup();
    s.installed();
    const flow = s.make();
    const run = await flow.start("spc_supabase");
    await writeFile(
      join(s.deps.dataDir, "update", "combined.json"),
      JSON.stringify({ ...run, state: "applying" }),
    );
    await s.make().resume();
    expect(s.calls).toEqual(["apply:base-2030.1.2"]);
    expect((await flow.status())?.id).toBe(run.id);
    expect((await flow.status())?.state).toBe("done");
  });

  it("preserves an unreadable recovery record and refuses to overwrite it", async () => {
    const s = await setup();
    const flow = s.make();
    await flow.start("spc_supabase");
    await writeFile(join(s.deps.dataDir, "update", "combined.json"), "{broken");
    await expect(flow.start("spc_other")).rejects.toThrow("cannot be read");
    expect(s.calls).toEqual(["server:2.1.0"]);
  });
});

it("releases automatic recovery after an image failure but keeps the server-installation safety gate", async () => {
  const s = await setup();
  const flow = s.make();
  const run = await flow.start("spc_supabase");
  expect(blocksAutomaticImageDownloads(run)).toBe(true);
  expect(blocksAutomaticImageDownloads({ ...run, state: "failed", failedStep: "server" })).toBe(true);
  expect(blocksAutomaticImageDownloads({ ...run, state: "failed", failedStep: "image" })).toBe(false);
  expect(blocksAutomaticImageDownloads({ ...run, state: "failed", failedStep: "applying" })).toBe(false);
  expect(blocksAutomaticImageDownloads({ ...run, state: "done" })).toBe(false);
});
