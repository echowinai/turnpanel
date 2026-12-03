import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountTools } from "@turnpanel/api";
import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it } from "vitest";
import { addonMessage, signAsset } from "../reaching/signed-download.js";
import { ADDON_STOPPED_AFTER_CRASHES, AddonManager, type AddonManagerDeps } from "./manager.js";
import { type FakeAddonState, type FakeProcess, fakeAddonSpawn } from "./testing/fake-addon.js";

const signer = generateKeyPairSync("ed25519");
const otherSigner = generateKeyPairSync("ed25519");
const rawKey = (k: typeof signer) =>
  k.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const TRUSTED = [{ keyId: "addon-key-1", publicKey: rawKey(signer) }];
const BASE = "https://addon.example.org/manifests";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface Release {
  version: string;
  bytes: Buffer;
  /** Signs with a key the build doesn't trust. */
  badSignature?: boolean;
  /** Serves other bytes than the signed hash. */
  damaged?: boolean;
}

const managers: AddonManager[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const m of managers.splice(0)) await m.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function build(
  o: {
    env?: Record<string, string>;
    official?: boolean;
    manifest?: boolean;
    onStart?: (p: FakeProcess, index: number) => Partial<FakeAddonState> | "fail" | undefined;
    deps?: Partial<AddonManagerDeps>;
  } = {},
) {
  // A short folder: Unix socket paths are limited to about 100 bytes.
  const dataDir = mkdtempSync(join(tmpdir(), "tp-am-"));
  dirs.push(dataDir);
  const config: ServerConfig = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: dataDir, ...o.env },
    platform: process.platform,
    home: dataDir,
  });
  const release: { current: Release } = {
    current: { version: "1.0.0", bytes: Buffer.from("addon binary 1.0.0".repeat(100)) },
  };
  const fetched: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    fetched.push(url);
    const r = release.current;
    if (url === `${BASE}/${process.platform}-${process.arch}.json`) {
      const asset = signAsset(
        {
          name: "turnpanel-addon",
          version: r.version,
          url: `https://addon.example.org/bin/${r.version}`,
          sha256: sha(r.bytes),
        },
        { keyId: "addon-key-1", privateKey: (r.badSignature ? otherSigner : signer).privateKey },
        addonMessage,
      );
      return new Response(JSON.stringify(asset), { headers: { "content-type": "application/json" } });
    }
    if (url === `https://addon.example.org/bin/${r.version}`)
      return new Response(r.damaged ? Buffer.from("something else entirely") : r.bytes);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const fake = fakeAddonSpawn(o.onStart ? { onStart: o.onStart } : {});
  const manager = new AddonManager({
    config,
    dataDir,
    manifestUrl: () => (o.manifest === false ? undefined : BASE),
    publicKeys: () => TRUSTED,
    official: () => o.official ?? o.manifest !== false,
    env: { PATH: "/usr/bin" },
    fetch: fakeFetch,
    spawn: fake.spawn,
    restartDelaysMs: [10, 20],
    readyTimeoutMs: 3_000,
    ...o.deps,
  });
  managers.push(manager);
  return { manager, config, dataDir, release, fetched, fake };
}

const until = async (check: () => boolean, what: string, ms = 3_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("the add-on manager", () => {
  it("fetches the signed add-on, checks it, starts it with its socket, state folder and token, and talks to it", async () => {
    const { manager, dataDir, fake } = build();
    await manager.start();
    expect(manager.status()).toMatchObject({ state: "running", version: "1.0.0", unsigned: false });
    const binary = join(
      dataDir,
      "node",
      "addon",
      `turnpanel-addon-1.0.0${process.platform === "win32" ? ".exe" : ""}`,
    );
    expect(readFileSync(binary).toString()).toBe("addon binary 1.0.0".repeat(100));
    const [proc] = fake.started;
    expect(proc?.binary).toBe(binary);
    expect(proc?.args[0]).toBe("serve");
    expect(proc?.args).toContain(join(dataDir, "node", "addon", "state"));
    if (process.platform !== "win32")
      expect(proc?.args).toEqual(
        expect.arrayContaining(["--socket", join(dataDir, "node", "addon", "addon.sock")]),
      );
    expect(proc?.token.length).toBeGreaterThan(30);

    expect(manager.client.has("account")).toBe(true);
    const usage = await manager.client.usage("acct-token-example-1");
    expect(usage.period).toBe("2026-10");
    // Every request carried the control token.
    expect(proc?.fake?.requests.every((r) => r.authorized)).toBe(true);
  });

  it("refuses a manifest whose signature doesn't check out, and keeps nothing", async () => {
    const { manager, dataDir, release, fake } = build();
    release.current = { ...release.current, badSignature: true };
    await manager.start();
    expect(manager.status()).toMatchObject({ state: "failed" });
    expect(manager.status().reason).toMatch(/signature/);
    expect(fake.started).toEqual([]);
    expect(existsSync(join(dataDir, "node", "addon", "turnpanel-addon-1.0.0"))).toBe(false);
    expect(manager.client.has("account")).toBe(false);
  });

  it("discards a download whose bytes don't match the signed hash", async () => {
    const { manager, dataDir, release, fake } = build();
    release.current = { ...release.current, damaged: true };
    await manager.start();
    expect(manager.status().state).toBe("failed");
    expect(manager.status().reason).toMatch(/damaged/);
    expect(fake.started).toEqual([]);
    expect(existsSync(join(dataDir, "node", "addon", "turnpanel-addon-1.0.0"))).toBe(false);
    expect(existsSync(join(dataDir, "node", "addon", "turnpanel-addon-1.0.0.part"))).toBe(false);
  });

  it("does nothing in a build from source, and says so plainly", async () => {
    const { manager, fetched, fake } = build({ manifest: false });
    await manager.start();
    expect(manager.status()).toMatchObject({ state: "not_installed", reason: accountTools.ADDON_MISSING });
    expect(fetched).toEqual([]);
    expect(fake.started).toEqual([]);
    expect(manager.client.presence()).toBe("absent");
    await expect(manager.client.usage("x")).rejects.toMatchObject({
      code: "unavailable",
      message: accountTools.ADDON_MISSING,
    });
  });

  it("runs addon_path without a signature in a source build, with no download", async () => {
    const path = "/home/sam-example/addon/target/debug/turnpanel-addon";
    const { manager, fetched, fake } = build({ manifest: false, env: { TURNPANEL_ADDON_PATH: path } });
    await manager.start();
    expect(manager.status()).toMatchObject({ state: "running", unsigned: true, path });
    expect(fake.started[0]?.binary).toBe(path);
    expect(fetched).toEqual([]);
  });

  it("refuses addon_path in an official build unless addon_unsigned is allow", async () => {
    const path = "/home/sam-example/addon/turnpanel-addon";
    const refused = build({ official: true, env: { TURNPANEL_ADDON_PATH: path } });
    await refused.manager.start();
    expect(refused.manager.status().state).toBe("refused");
    expect(refused.manager.status().reason).toMatch(/addon_unsigned/);
    expect(refused.fake.started).toEqual([]);
    expect(refused.manager.client.presence()).toBe("absent");

    const allowed = build({
      official: true,
      env: { TURNPANEL_ADDON_PATH: path, TURNPANEL_ADDON_UNSIGNED: "allow" },
    });
    await allowed.manager.start();
    expect(allowed.manager.status()).toMatchObject({ state: "running", unsigned: true });
    expect(allowed.fetched).toEqual([]);
  });

  it("never starts in air-gapped mode, and stops when air-gapped mode is turned on", async () => {
    const gapped = build({ env: { TURNPANEL_AIR_GAP: "on" } });
    await gapped.manager.start();
    expect(gapped.manager.status().state).toBe("air_gap");
    expect(gapped.fetched).toEqual([]);
    expect(gapped.fake.started).toEqual([]);
    await expect(gapped.manager.client.usage("x")).rejects.toMatchObject({ code: "unavailable_in_air_gap" });

    const { manager, config, fake } = build();
    await manager.start();
    expect(manager.status().state).toBe("running");
    config.values.airGap = true;
    await manager.reconcile();
    expect(manager.status().state).toBe("air_gap");
    expect(fake.started[0]?.exited).toBe(true);
    expect(manager.client.has("account")).toBe(false);
    config.values.airGap = false;
    await manager.reconcile();
    expect(manager.status().state).toBe("running");
    expect(fake.started).toHaveLength(2);
  });

  it("restarts after a crash with backoff, and stops trying after three crashes in five minutes", async () => {
    const { manager, fake } = build();
    await manager.start();
    await fake.started[0]?.crash();
    await until(() => manager.status().state === "running" && fake.started.length === 2, "the first restart");
    await fake.started[1]?.crash();
    await until(
      () => manager.status().state === "running" && fake.started.length === 3,
      "the second restart",
    );
    await fake.started[2]?.crash();
    await until(() => manager.status().state === "failed", "giving up");
    expect(manager.status().reason).toContain(ADDON_STOPPED_AFTER_CRASHES);
    await new Promise((r) => setTimeout(r, 80));
    expect(fake.started).toHaveLength(3);
    expect(manager.client.presence()).toBe("down");
  });

  it("counts a binary that won't start as a crash", async () => {
    const { manager, fake } = build({ onStart: (_p, i) => (i === 0 ? "fail" : undefined) });
    await manager.start();
    expect(manager.status().state).toBe("failed");
    await until(() => manager.status().state === "running", "the retry");
    expect(fake.started).toHaveLength(2);
  });

  it("refuses an add-on that speaks another protocol", async () => {
    const { manager } = build({
      onStart: () => ({ protocol: 2 }) as Partial<FakeAddonState>,
      deps: { maxCrashes: 1 },
    });
    await manager.start();
    expect(manager.status().state).toBe("failed");
    expect(manager.status().reason).toMatch(/protocol 2/);
  });

  it("swaps in a new version between requests: starts the new one, moves calls to it, then stops the old one", async () => {
    const { manager, release, dataDir, fake } = build();
    await manager.start();
    const old = fake.started[0];
    if (old?.fake) old.fake.state.delayMs = 150;
    // A request in flight on the old process.
    const inFlight = manager.client.usage("acct-token-example-1");
    await new Promise((r) => setTimeout(r, 20));
    release.current = { version: "1.1.0", bytes: Buffer.from("addon binary 1.1.0".repeat(100)) };
    const update = manager.checkForUpdate();
    // The request on the old process finishes normally.
    expect((await inFlight).period).toBe("2026-10");
    await update;
    expect(manager.status()).toMatchObject({ state: "running", version: "1.1.0" });
    expect(fake.started).toHaveLength(2);
    expect(old?.exited).toBe(true);
    if (process.platform !== "win32")
      expect(fake.started[1]?.args).toContain(join(dataDir, "node", "addon", "addon-2.sock"));
    expect(existsSync(join(dataDir, "node", "addon", "turnpanel-addon-1.0.0"))).toBe(false);
    await manager.client.usage("acct-token-example-1");
    expect(fake.started[1]?.fake?.calls("/v1/account/usage")).toHaveLength(1);
    // Nothing new: the check leaves the running one alone.
    await manager.checkForUpdate();
    expect(fake.started).toHaveLength(2);
  });

  it("keeps the running version when the new one won't start", async () => {
    const { manager, release, fake } = build({ onStart: (_p, i) => (i === 1 ? "fail" : undefined) });
    await manager.start();
    release.current = { version: "1.1.0", bytes: Buffer.from("addon binary 1.1.0") };
    await manager.checkForUpdate();
    expect(manager.status()).toMatchObject({ state: "running", version: "1.0.0" });
    expect(manager.status().updateProblem).toMatch(/couldn't be started/);
    expect(fake.started[0]?.exited).toBe(false);
  });
});

describe("the add-on bundled with the build (addon.md §2)", () => {
  /** Writes a bundled copy like the release workflow does: `addon/manifest.json` beside the binary. */
  function bundle(
    o: { version?: string; bytes?: Buffer; signWith?: typeof signer; damaged?: boolean } = {},
  ): string {
    const dir = mkdtempSync(join(tmpdir(), "tp-bundle-"));
    dirs.push(dir);
    const version = o.version ?? "1.0.0";
    const bytes = o.bytes ?? Buffer.from(`addon binary ${version}`.repeat(100));
    const name = `turnpanel-addon${process.platform === "win32" ? ".exe" : ""}`;
    writeFileSync(join(dir, name), o.damaged ? Buffer.from("tampered") : bytes);
    const manifest = signAsset(
      { name: "turnpanel-addon", version, url: "https://addon.example.org/unused", sha256: sha(bytes) },
      { keyId: "addon-key-1", privateKey: (o.signWith ?? signer).privateKey },
      addonMessage,
    );
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    return dir;
  }
  const offline = (async () => {
    throw new Error("network is down");
  }) as unknown as typeof fetch;

  it("installs on the first start with no network, after the same checks as a download", async () => {
    const dir = bundle();
    const { manager, dataDir, fake } = build({ deps: { bundledDir: () => dir, fetch: offline } });
    await manager.start();
    expect(manager.status()).toMatchObject({ state: "running", version: "1.0.0", bundledProblem: null });
    const binary = join(
      dataDir,
      "node",
      "addon",
      `turnpanel-addon-1.0.0${process.platform === "win32" ? ".exe" : ""}`,
    );
    expect(readFileSync(binary).toString()).toBe("addon binary 1.0.0".repeat(100));
    expect(fake.started[0]?.binary).toBe(binary);
    expect(JSON.parse(readFileSync(join(dataDir, "node", "addon", "installed.json"), "utf8"))).toMatchObject({
      version: "1.0.0",
    });
  });

  it("works with the bundle alone when the build names no manifest address", async () => {
    const dir = bundle();
    const { manager, fetched } = build({ manifest: false, deps: { bundledDir: () => dir } });
    await manager.start();
    expect(manager.status().state).toBe("running");
    expect(fetched).toEqual([]);
  });

  it("replaces an older installed version, and leaves a newer one alone", async () => {
    const first = build();
    await first.manager.start();
    expect(first.manager.status().version).toBe("1.0.0");
    await first.manager.stop();

    const again = (bundledDir: string) => {
      const m = new AddonManager({
        config: first.config,
        dataDir: first.dataDir,
        manifestUrl: () => BASE,
        publicKeys: () => TRUSTED,
        env: { PATH: "/usr/bin" },
        fetch: offline,
        spawn: fakeAddonSpawn({ onStart: () => ({ version: "1.2.0" }) }).spawn,
        bundledDir: () => bundledDir,
        readyTimeoutMs: 3_000,
      });
      managers.push(m);
      return m;
    };
    // A newer bundle (a core update) is installed with the network down.
    const second = again(bundle({ version: "1.2.0" }));
    await second.start();
    expect(second.status()).toMatchObject({ state: "running", version: "1.2.0" });
    await second.stop();

    // An older bundle does not replace the installed 1.2.0.
    const third = again(bundle({ version: "1.1.0" }));
    await third.start();
    expect(third.status()).toMatchObject({ state: "running", version: "1.2.0" });
    expect(existsSync(join(first.dataDir, "node", "addon", "turnpanel-addon-1.1.0"))).toBe(false);
  });

  it("ignores a bundle signed by a key the build doesn't trust, and says so", async () => {
    const dir = bundle({ signWith: otherSigner });
    const { manager, dataDir, fake } = build({ manifest: false, deps: { bundledDir: () => dir } });
    await manager.start();
    expect(fake.started).toEqual([]);
    expect(manager.status().state).toBe("failed");
    expect(manager.status().bundledProblem).toMatch(/bundled with this build was ignored.*signature/);
    expect(existsSync(join(dataDir, "node", "addon", "installed.json"))).toBe(false);
  });

  it("ignores a bundle whose binary doesn't match the signed hash, keeping nothing", async () => {
    const dir = bundle({ damaged: true });
    const { manager, dataDir, fake } = build({ manifest: false, deps: { bundledDir: () => dir } });
    await manager.start();
    expect(fake.started).toEqual([]);
    expect(manager.status().bundledProblem).toMatch(/doesn't match the hash/);
    const addonDir = join(dataDir, "node", "addon");
    expect(existsSync(join(addonDir, "installed.json"))).toBe(false);
    expect(existsSync(join(addonDir, "turnpanel-addon-1.0.0.part"))).toBe(false);
  });

  it("falls back to a signed download when the bundle fails its check", async () => {
    const dir = bundle({ damaged: true });
    const { manager } = build({ deps: { bundledDir: () => dir } });
    await manager.start();
    expect(manager.status()).toMatchObject({ state: "running", version: "1.0.0" });
    expect(manager.status().bundledProblem).toMatch(/ignored/);
  });

  it("never downgrades to an older remote manifest than the bundled copy", async () => {
    const dir = bundle({ version: "1.5.0" });
    const { manager, release, fetched } = build({
      deps: { bundledDir: () => dir },
      onStart: () => ({ version: "1.5.0" }),
    });
    release.current = { version: "1.0.0", bytes: Buffer.from("old") };
    await manager.start();
    expect(manager.status().version).toBe("1.5.0");
    expect(fetched.some((u) => u.includes("/bin/"))).toBe(false);
  });
});
