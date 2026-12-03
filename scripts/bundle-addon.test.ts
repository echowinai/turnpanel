import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error a plain script with no types
import { bundleAddon, verifyManifest } from "./bundle-addon.mjs";

const signer = generateKeyPairSync("ed25519");
const stranger = generateKeyPairSync("ed25519");
const raw = (k: typeof signer) =>
  k.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const KEYS = [{ keyId: "k1", publicKey: raw(signer) }];
const BINARY = Buffer.from("fake add-on binary".repeat(50));

let server: Server;
let base: string;
let out: string;
/** What the local server answers, by path; tests change it. */
let routes: Record<string, { status?: number; body: Buffer | string }>;

function manifestFor(over: Record<string, unknown> = {}, key = signer) {
  const sha256 = createHash("sha256").update(BINARY).digest("hex");
  const m = {
    name: "turnpanel-addon",
    version: "1.4.0",
    url: `${base.replace("/manifests", "")}/bin/1.4.0`,
    sha256,
    keyId: "k1",
    ...over,
  };
  return {
    ...m,
    signature: sign(null, Buffer.from(`${m.version}:${m.sha256}`), key.privateKey).toString("base64"),
    ...over,
  };
}

beforeEach(async () => {
  routes = {};
  server = createServer((req, res) => {
    const r = routes[req.url ?? ""];
    res.statusCode = r?.status ?? (r ? 200 : 404);
    res.end(r?.body ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/manifests`;
  routes["/bin/1.4.0"] = { body: BINARY };
  out = mkdtempSync(join(tmpdir(), "tp-bundle-script-"));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(out, { recursive: true, force: true });
});

const run = (platform = "linux-x64") =>
  bundleAddon({ platform, version: "1.4.0", base, keys: KEYS, outDir: out });

describe("bundle-addon", () => {
  it("writes the checked binary and its manifest", async () => {
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor()) };
    const done = await run();
    expect(readFileSync(done.binary)).toEqual(BINARY);
    expect(JSON.parse(readFileSync(join(out, "addon", "manifest.json"), "utf8"))).toMatchObject({
      version: "1.4.0",
      keyId: "k1",
    });
    expect(done.binary.endsWith("turnpanel-addon")).toBe(true);
  });

  it("bundles the pinned version even after a newer one is live", async () => {
    routes["/manifests/linux-x64.json"] = { body: JSON.stringify(manifestFor({ version: "1.5.0" })) };
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor()) };
    const done = await run();
    expect(readFileSync(done.binary)).toEqual(BINARY);
  });

  it("names the Windows binary .exe", async () => {
    routes["/manifests/1.4.0/win32-x64.json"] = { body: JSON.stringify(manifestFor()) };
    const done = await run("win32-x64");
    expect(done.binary.endsWith("turnpanel-addon.exe")).toBe(true);
  });

  it("fails on a manifest signed by a key it doesn't trust, and writes nothing", async () => {
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor({}, stranger)) };
    await expect(run()).rejects.toThrow(/signature .* does not check out/);
    expect(existsSync(join(out, "addon"))).toBe(false);
  });

  it("fails on an unknown key id, a wrong version, or a missing field", async () => {
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor({ keyId: "other" })) };
    await expect(run()).rejects.toThrow(/not among the public keys/);
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor({ version: "1.3.0" })) };
    await expect(run()).rejects.toThrow(/pins 1\.4\.0/);
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify({ ...manifestFor(), url: "" }) };
    await expect(run()).rejects.toThrow(/no url/);
  });

  it("fails when the binary doesn't match the signed hash", async () => {
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor()) };
    routes["/bin/1.4.0"] = { body: Buffer.from("tampered") };
    await expect(run()).rejects.toThrow(/does not match its signed hash/);
    expect(existsSync(join(out, "addon", "turnpanel-addon"))).toBe(false);
  });

  it("fails when the manifest or the binary is missing, or the manifest isn't JSON", async () => {
    await expect(run()).rejects.toThrow(/answered 404/);
    routes["/manifests/1.4.0/linux-x64.json"] = { body: JSON.stringify(manifestFor()) };
    delete routes["/bin/1.4.0"];
    await expect(run()).rejects.toThrow(/binary answered 404/);
    routes["/manifests/1.4.0/linux-x64.json"] = { body: "<html>" };
    await expect(run()).rejects.toThrow(/not JSON/);
  });

  it("rejects an unknown platform and an empty key list", async () => {
    await expect(run("plan9-x64")).rejects.toThrow(/unknown platform/);
    expect(() => verifyManifest(manifestFor(), { version: "1.4.0", keys: [] })).toThrow(/no public keys/);
  });
});
