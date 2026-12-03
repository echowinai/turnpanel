import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig, setReleasesBase } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness } from "../identity/harness.js";
import { BaseImages } from "../machine/base-images.js";
import { signAsset } from "../reaching/signed-download.js";
import { NO_BASE_IMAGE, type SpaceRuntime, type SpaceSpec } from "../runtime/types.js";
import { Hub } from "../stream/hub.js";
import { MemoryAudit } from "../testing/fakes.js";
import { SpaceManager } from "./space-manager.js";
import { SpaceStore } from "./space-store.js";

/**
 * A brand-new computer with no base image cached (base-image.md section 5, ticket #185): the first space is started
 * before the download is done, waits instead of failing, and starts by itself once the image is here. The pieces are
 * wired as server.ts wires them: the manager asks the image store for the download, the store reports on
 * `workspace:image`, and "done" there starts the spaces that were waiting.
 */

const signer = generateKeyPairSync("ed25519");
const keyId = "test-key";
const publicKey = signer.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const bytes = Buffer.from("pretend this is an ext4 image".repeat(200));

beforeAll(() => setReleasesBase("https://releases.example.org/v2"));
afterAll(() => setReleasesBase(undefined));

function freshComputer(o: { dropFirst?: number } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-first-start-"));
  const config = loadServerConfig({ platform: "linux", home: dataDir, env: {}, readFile: () => "" });
  let drops = o.dropFirst ?? 0;
  // The image server: the network drops `dropFirst` times, then the download goes through.
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/manifest-arm64.json"))
      return Response.json(
        signAsset(
          {
            name: "base-image",
            version: "base-2026.11.1",
            url: "https://example.org/base.img",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            size: bytes.length,
          },
          { keyId, privateKey: signer.privateKey },
        ),
      );
    if (drops > 0) {
      drops -= 1;
      throw new TypeError("fetch failed");
    }
    return new Response(bytes);
  };
  const hub = new Hub();
  const images = new BaseImages({
    config,
    dataDir,
    trusted: [{ keyId, publicKey }],
    arch: "arm64",
    fetch,
    publish: (event) => hub.publish("workspace:image", event),
    audit: { record: () => {} },
    retryDelaysMs: [1, 1, 1],
  });

  const db = new Harness().db;
  db.run("delete from spaces where kind = 'regular'");
  db.run(
    "insert into spaces (id, name, kind, home_node_id, resources, network_policy, image_version, created_at) values ('spc_first', 'Team', 'regular', 'node_a', ?, ?, null, '2026-11-17T09:00:00Z')",
    [
      JSON.stringify({ vcpus: 2, memoryMiB: 2048, diskGiB: 20 }),
      JSON.stringify({ mode: "open", extraPorts: [] }),
    ],
  );
  const store = new SpaceStore(db);
  // A runtime that boots only an image that is on the disk, as the VM and container runtimes do.
  let status = "stopped";
  let booted: string | null = null;
  const specs = new Map<string, SpaceSpec>();
  const runtime = {
    ensure: async (spec: SpaceSpec) => void specs.set(spec.spaceId, spec),
    start: async (id: string) => {
      const version = specs.get(id)?.imageVersion;
      if (!version || version === NO_BASE_IMAGE || !existsSync(images.pathOf(version)))
        throw new Error("This computer is still getting the environment spaces run on (the base image).");
      booted = version;
      status = "running";
    },
    stop: async () => {
      status = "stopped";
    },
    status: () => status,
    on: () => () => undefined,
    capabilities: () => ({ vms: true, containers: true, maxVcpus: 4, memoryMiB: 8192, gpu: false }),
  } as unknown as SpaceRuntime;
  let asked: Promise<void> = Promise.resolve();
  const manager = new SpaceManager({
    dataDir,
    store,
    contexts: () => ({ get: () => ({ jobs: { interruptAll: async () => undefined } }) }) as never,
    hub,
    audit: new MemoryAudit() as never,
    localNodeId: "node_a",
    runtime,
    imageVersion: () => images.currentSync(),
    hasImage: (v) => existsSync(images.pathOf(v)),
    needImage: () => {
      asked = images.ensure().then(() => undefined);
    },
    hostLauncher: {} as never,
    guestLauncher: () => ({}) as never,
  });
  let started: Promise<void> = Promise.resolve();
  hub.subscribe("workspace:image", (e) => {
    if ((e as { state?: string }).state === "done") started = manager.retryFailedStarts();
  });
  return {
    images,
    manager,
    space: () => store.require("spc_first"),
    status: () => status,
    booted: () => booted,
    /** The download the space asked for has begun. */
    asked: () => asked,
    settled: async () => {
      await asked;
      await images.idle();
      await started;
    },
  };
}

describe("a brand-new computer without the base image", () => {
  it("lets the first space be started at once: it waits with progress, downloads, then starts by itself", async () => {
    const c = freshComputer();
    expect(c.images.readiness()).toEqual({ ready: false, state: "missing" });
    // Nothing downloaded yet, and starting the space doesn't fail.
    await expect(c.manager.bringUp(c.space())).resolves.toBeUndefined();
    expect(c.manager.waitingForImage("spc_first")).toBe(true);
    // Waiting started the download now, not at the next retry, and the progress is there to show.
    await c.asked();
    expect(c.images.state().state).toMatch(/downloading|verifying|done/);
    expect(c.images.readiness().ready).toBe(c.images.state().state === "done");
    await c.settled();
    expect(c.status()).toBe("running");
    expect(c.booted()).toBe("base-2026.11.1");
    expect(c.space().imageVersion).toBe("base-2026.11.1");
    expect(c.manager.waitingForImage("spc_first")).toBe(false);
    expect(c.images.readiness()).toMatchObject({ ready: true, version: "base-2026.11.1" });
  });

  it("rides out a flaky network: the download tries again by itself and the space still starts", async () => {
    const c = freshComputer({ dropFirst: 2 });
    await c.manager.bringUp(c.space());
    await c.settled();
    expect(c.status()).toBe("running");
  });
});
