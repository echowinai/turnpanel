import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig, setBaseImageVersion, setReleasesBase } from "@turnpanel/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signAsset } from "../reaching/signed-download.js";
import { BaseImages } from "./base-images.js";

/** First run (base-image.md section 5): the node fetches an image by itself when it has none and can use one. */

const signer = generateKeyPairSync("ed25519");
const keyId = "test-key";
const publicKey = signer.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const bytes = Buffer.from("pretend this is an ext4 image".repeat(100));

const fakeFetch: typeof fetch = async (input) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith("/latest/manifest-arm64.json"))
    return Response.json({
      ...signAsset(
        {
          name: "base-image",
          version: "base-2026.11.1",
          url: "https://example.org/base.img",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        },
        { keyId, privateKey: signer.privateKey },
      ),
      // Release metadata rides beside the signed fields (base-image.md section 6.1).
      release: {
        security: true,
        notes: "Fixes the browser crashing on start.",
        notesUrl: "javascript:alert(1)",
      },
    });
  if (url === "https://example.org/base.img") return new Response(bytes);
  return new Response("not found", { status: 404 });
};

beforeAll(() => setReleasesBase("https://releases.example.org/v2"));
afterAll(() => setReleasesBase(undefined));

function images(o: { canRunVms?: boolean; env?: Record<string, string>; retryDelaysMs?: number[] } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "tp-images-"));
  const config = loadServerConfig({
    platform: "darwin",
    home: dataDir,
    env: o.env ?? {},
    readFile: () => "",
  });
  const store = new BaseImages({
    config,
    dataDir,
    trusted: [{ keyId, publicKey }],
    arch: "arm64",
    fetch: fakeFetch,
    publish: () => {},
    audit: { record: () => {} },
    canRunVms: () => o.canRunVms ?? true,
    ...(o.retryDelaysMs ? { retryDelaysMs: o.retryDelaysMs } : {}),
  });
  return { store, dataDir };
}

describe("making sure there is a base image", () => {
  it("downloads the current one by itself when the node has none", async () => {
    const { store } = images();
    expect(await store.ensure()).toBe(true);
    await store.idle();
    expect(store.state().state).toBe("done");
    expect(await store.current()).toBe("base-2026.11.1");
    // Once it's there, nothing more is fetched.
    expect(await store.ensure()).toBe(false);
  });

  it("downloads and checks the app's pinned image even when latest is newer", async () => {
    setBaseImageVersion("base-2026.11.1");
    const seen: string[] = [];
    const dataDir = mkdtempSync(join(tmpdir(), "tp-image-pin-"));
    const store = new BaseImages({
      config: loadServerConfig({ platform: "darwin", home: dataDir, env: {}, readFile: () => "" }),
      dataDir,
      trusted: [{ keyId, publicKey }],
      arch: "arm64",
      fetch: async (input, init) => {
        const url = String(input);
        seen.push(url);
        return fakeFetch(url.replace("/base-2026.11.1/manifest-", "/latest/manifest-"), init);
      },
      publish: () => {},
      audit: { record: () => {} },
    });
    try {
      mkdirSync(join(dataDir, "images"), { recursive: true });
      writeFileSync(join(dataDir, "images", "base-2026.10.2.img"), "old image");
      expect(await store.current()).toBeNull();
      expect(store.currentSync()).toBeNull();
      await store.ensure();
      await store.idle();
      await store.check();
      expect(await store.current()).toBe("base-2026.11.1");
      expect(store.currentSync()).toBe("base-2026.11.1");
      expect(seen.filter((s) => s.includes("manifest-"))).toEqual([
        "https://releases.example.org/v2/base-images/base-2026.11.1/manifest-arm64.json",
        "https://releases.example.org/v2/base-images/base-2026.11.1/manifest-arm64.json",
      ]);
    } finally {
      setBaseImageVersion(undefined);
      store.stop();
    }
  });

  it("downloads the older image a space restored here was made on, and keeps the current one current", async () => {
    const old = Buffer.from("the image a space was made on elsewhere".repeat(50));
    const seen: string[] = [];
    const dataDir = mkdtempSync(join(tmpdir(), "tp-image-restored-"));
    const store = new BaseImages({
      config: loadServerConfig({ platform: "darwin", home: dataDir, env: {}, readFile: () => "" }),
      dataDir,
      trusted: [{ keyId, publicKey }],
      arch: "arm64",
      fetch: async (input, init) => {
        const url = String(input);
        seen.push(url);
        if (url.endsWith("/base-2026.10.2/manifest-arm64.json"))
          return Response.json(
            signAsset(
              {
                name: "base-image",
                version: "base-2026.10.2",
                url: "https://example.org/old.img",
                sha256: createHash("sha256").update(old).digest("hex"),
                size: old.length,
              },
              { keyId, privateKey: signer.privateKey },
            ),
          );
        if (url === "https://example.org/old.img") return new Response(old);
        return fakeFetch(input, init);
      },
      publish: () => {},
      audit: { record: () => {} },
    });
    // A node with no image yet: the current one comes first, and the space's straight after it.
    store.useSpaces(() => ["base-2026.11.1", "base-2026.10.2", "base-2026.10.2"]);
    expect(await store.ensure()).toBe(true);
    await store.idle();
    await new Promise((r) => setTimeout(r, 0));
    await store.idle();
    expect(store.state()).toMatchObject({ state: "done", version: "base-2026.10.2" });
    expect(existsSync(store.pathOf("base-2026.10.2"))).toBe(true);
    expect(await store.current()).toBe("base-2026.11.1");
    expect(await store.ensure()).toBe(false);
    expect(seen.filter((u) => u.includes("manifest-"))).toEqual([
      "https://releases.example.org/v2/base-images/latest/manifest-arm64.json",
      "https://releases.example.org/v2/base-images/base-2026.10.2/manifest-arm64.json",
    ]);
  });

  it("leaves an image that is already there", async () => {
    const { store, dataDir } = images();
    mkdirSync(join(dataDir, "images"), { recursive: true });
    writeFileSync(join(dataDir, "images", "base-2026.10.2.img"), "x");
    expect(await store.ensure()).toBe(false);
  });

  it("doesn't download on a machine that can't run VMs, or in air-gapped mode", async () => {
    expect(await images({ canRunVms: false }).store.ensure()).toBe(false);
    expect(await images({ env: { TURNPANEL_AIR_GAP: "1" } }).store.ensure()).toBe(false);
  });

  it("tries again after a failed download", async () => {
    const { store } = images({ retryDelaysMs: [] });
    let fail = true;
    const flaky: typeof fetch = async (input, init) => {
      if (fail) throw new Error("offline");
      return fakeFetch(input, init);
    };
    (store as unknown as { d: { fetch: typeof fetch } }).d.fetch = flaky;
    await store.ensure();
    await store.idle();
    expect(store.state().state).toBe("failed");
    fail = false;
    expect(await store.ensure()).toBe(true);
    await store.idle();
    expect(await store.current()).toBe("base-2026.11.1");
  });
});

describe("a download that fails", () => {
  it("tries again by itself when the network drops, and finishes without anyone asking", async () => {
    const { store } = images({ retryDelaysMs: [1, 1] });
    let drops = 2;
    const flaky: typeof fetch = async (input, init) => {
      if (drops > 0) {
        drops -= 1;
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
        });
      }
      return fakeFetch(input, init);
    };
    (store as unknown as { d: { fetch: typeof fetch } }).d.fetch = flaky;
    await store.ensure();
    await store.idle();
    expect(store.state().state).toBe("done");
    expect(await store.current()).toBe("base-2026.11.1");
  });

  it("says the network was the problem when every try failed, and never sends the person to download it by hand", async () => {
    const { store } = images({ retryDelaysMs: [1] });
    const offline: typeof fetch = async () => {
      throw new TypeError("fetch failed");
    };
    (store as unknown as { d: { fetch: typeof fetch } }).d.fetch = offline;
    await store.ensure();
    await store.idle();
    const d = store.state();
    expect(d).toMatchObject({ state: "failed", reason: "network" });
    expect(d.error).toMatch(/internet connection/);
    expect(d.error).not.toMatch(/Settings/);
  });

  it("says when the disk is full, and doesn't keep trying", async () => {
    const { store } = images({ retryDelaysMs: [1, 1] });
    let calls = 0;
    const full: typeof fetch = async () => {
      calls += 1;
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
    (store as unknown as { d: { fetch: typeof fetch } }).d.fetch = full;
    await store.ensure();
    await store.idle();
    expect(store.state()).toMatchObject({ state: "failed", reason: "disk" });
    expect(store.state().error).toMatch(/free disk space/);
    expect(calls).toBe(1);
  });
});

describe("whether the node is ready to start spaces", () => {
  it("is not ready until the image is here, with the download's progress, then ready", async () => {
    const { store } = images();
    expect(store.readiness()).toEqual({ ready: false, state: "missing" });
    store.start();
    expect(store.readiness()).toMatchObject({ ready: false, state: "downloading" });
    await store.idle();
    expect(store.readiness()).toEqual({ ready: true, state: "ready", version: "base-2026.11.1" });
  });

  it("needs nothing on a machine that runs no sandboxes", () => {
    const { store } = images({ canRunVms: false });
    expect(store.readiness()).toEqual({ ready: true, state: "not_needed" });
  });
});

describe("a release's metadata", () => {
  it("is kept beside the image it came with, a link only when it is a web page", async () => {
    const { store } = images();
    expect(await store.ensure()).toBe(true);
    await store.idle();
    expect(store.releaseOf("base-2026.11.1")).toEqual({
      security: true,
      notes: "Fixes the browser crashing on start.",
      notesUrl: null,
    });
  });

  it("is read from the daily check too, and goes when its image is pruned", async () => {
    const { store, dataDir } = images();
    mkdirSync(join(dataDir, "images"), { recursive: true });
    writeFileSync(join(dataDir, "images", "base-2026.10.1.img"), "old");
    await store.check();
    expect(store.releaseOf("base-2026.11.1")?.security).toBe(true);
    expect(store.releaseOf("base-2026.10.1")).toBeNull();
    store.start();
    await store.idle();
    expect(await store.prune(new Set())).toEqual(["base-2026.10.1"]);
    expect(store.releaseOf("base-2026.11.1")?.notes).toBe("Fixes the browser crashing on start.");
  });
});

describe("a requested image version", () => {
  it("rejects a signed manifest for a different version before downloading bytes", async () => {
    const { store } = images();
    const requests: string[] = [];
    (store as unknown as { d: { fetch: typeof fetch } }).d.fetch = async (input, init) => {
      requests.push(String(input));
      return fakeFetch(String(input).replace("base-2026.11.99", "latest"), init);
    };
    store.start("base-2026.11.99");
    await store.idle();
    expect(store.state()).toMatchObject({
      state: "failed",
      error: expect.stringContaining("expected base-2026.11.99"),
    });
    expect(requests).toHaveLength(1);
    expect(await store.kept()).toEqual([]);
  });
});

describe("combined installer gating", () => {
  it("does not automatically fetch an image until the combined continuation permits it", async () => {
    const { store } = images();
    let allowed = false;
    (store as unknown as { d: { canAutoDownload: () => Promise<boolean> } }).d.canAutoDownload = async () =>
      allowed;
    expect(await store.ensure()).toBe(false);
    expect(store.state().state).toBe("idle");
    allowed = true;
    expect(await store.ensure()).toBe(true);
    await store.idle();
    expect(store.state().state).toBe("done");
  });
});

it("returns the requested download result even when automatic recovery fetches another image next", async () => {
  const { store } = images();
  store.useSpaces(() => ["base-2026.10.2"]);
  (store as unknown as { d: { fetch: typeof fetch } }).d.fetch = async (input, init) =>
    fakeFetch(String(input).replace("base-2026.11.1", "latest"), init);
  const requested = await store.downloadVersion("base-2026.11.1");
  await store.idle();
  expect(requested).toMatchObject({ state: "done", version: "base-2026.11.1" });
  expect(store.state()).toMatchObject({ state: "failed", version: "base-2026.10.2" });
  expect(existsSync(store.pathOf("base-2026.11.1"))).toBe(true);
});
