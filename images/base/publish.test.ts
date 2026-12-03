import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  downloadSigned,
  fetchManifest,
  parseSignedAsset,
  verifyAsset,
} from "../../apps/server/src/reaching/signed-download.js";
// @ts-expect-error a plain script with no types
import { ARCH_NAMES, privateKeyFromSeed, publish } from "./publish.mjs";

const SEED = randomBytes(32).toString("base64");
const KEY_ID = "test-key";
const publicRaw = createPublicKey(privateKeyFromSeed(SEED))
  .export({ type: "spki", format: "der" })
  .subarray(-32)
  .toString("base64");
const TRUSTED = [{ keyId: KEY_ID, publicKey: publicRaw }];
const VERSION = "base-2026.10.3";
const IMAGE = randomBytes(64 * 1024);

let dir: string;
let out: string;

function makeBuild(arch: string, image: Buffer = IMAGE) {
  const stem = `${VERSION}-${arch}`;
  writeFileSync(join(out, `${stem}.img`), image);
  writeFileSync(join(out, `${stem}.packages`), "musl-1.2.5\n");
  writeFileSync(
    join(out, `${stem}.json`),
    JSON.stringify({
      version: VERSION,
      arch,
      file: `${stem}.img`,
      sha256: createHash("sha256").update(image).digest("hex"),
      sizeBytes: image.length,
      components: { alpine: "3.24.3" },
      builtAt: "2026-10-28T00:00:00.000Z",
    }),
  );
}

const quiet = () => {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "publish-test-"));
  out = join(dir, "out");
  mkdirSync(out);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(arch: string, extra: Record<string, unknown> = {}) {
  return publish({
    outDir: out,
    version: VERSION,
    arch,
    keyText: SEED,
    keyId: KEY_ID,
    bucket: "bkt",
    publicBase: "http://example.invalid/",
    dryRun: true,
    manifestDir: join(dir, "m"),
    log: quiet,
    // Fast in tests; a real publish uses 19.
    compressionLevel: 1,
    ...extra,
  });
}

describe("base image manifest", () => {
  it("defers latest while publishing immutable images in an app release", async () => {
    makeBuild("aarch64");
    const { plan } = await run("aarch64", { deferLatest: true });
    expect(plan.some((u: { key: string }) => u.key.includes("/latest/"))).toBe(false);
    expect(plan.some((u: { key: string }) => u.key.endsWith("manifest-arm64.json"))).toBe(true);
  });

  it.each(["aarch64", "x86_64"])("passes core's verification for %s", async (arch) => {
    makeBuild(arch);
    const { manifest } = await run(arch);
    const asset = parseSignedAsset(JSON.parse(JSON.stringify(manifest)));
    expect(() => verifyAsset(asset, TRUSTED)).not.toThrow();
    expect(asset.url).toBe(`http://example.invalid/v2/base-images/${VERSION}/${VERSION}-${arch}.img`);
    expect(asset.size).toBe(IMAGE.length);
  });

  it("carries the release metadata core reads, and leaves it out when nothing was said", async () => {
    makeBuild("aarch64");
    const plain = await run("aarch64");
    expect(parseSignedAsset(JSON.parse(JSON.stringify(plain.manifest))).release).toBeUndefined();
    const { manifest } = await run("aarch64", {
      release: { security: true, notes: " Patches OpenSSL. ", notesUrl: "https://example.org/notes" },
    });
    const asset = parseSignedAsset(JSON.parse(JSON.stringify(manifest)));
    expect(() => verifyAsset(asset, TRUSTED)).not.toThrow();
    expect(asset.release).toEqual({
      security: true,
      notes: "Patches OpenSSL.",
      notesUrl: "https://example.org/notes",
    });
    await expect(run("aarch64", { release: { notesUrl: "http://example.org" } })).rejects.toThrow(/https/);
  });

  it("names the file core asks for", async () => {
    makeBuild("aarch64");
    const { manifestPath, plan } = await run("aarch64");
    expect(manifestPath.endsWith(`manifest-${ARCH_NAMES.aarch64}.json`)).toBe(true);
    expect(plan.map((u: { key: string }) => u.key)).toEqual([
      `v2/base-images/${VERSION}/${VERSION}-aarch64.img`,
      `v2/base-images/${VERSION}/${VERSION}-aarch64.img.zst`,
      `v2/base-images/${VERSION}/${VERSION}-aarch64.packages`,
      `v2/base-images/${VERSION}/manifest-arm64.json`,
      "v2/base-images/latest/manifest-arm64.json",
    ]);
  });

  it("is rejected by core when the key, version or hash is not the signed one", async () => {
    makeBuild("aarch64");
    const { manifest } = await run("aarch64");
    const asset = parseSignedAsset(manifest);
    const otherKey = [{ keyId: KEY_ID, publicKey: randomBytes(32).toString("base64") }];
    expect(() => verifyAsset(asset, otherKey)).toThrow();
    expect(() => verifyAsset({ ...asset, version: "base-2026.10.4" }, TRUSTED)).toThrow();
    expect(() => verifyAsset({ ...asset, sha256: "0".repeat(64) }, TRUSTED)).toThrow();
  });

  it("refuses an image that does not match its build record", async () => {
    makeBuild("aarch64");
    writeFileSync(join(out, `${VERSION}-aarch64.img`), randomBytes(10));
    await expect(run("aarch64")).rejects.toThrow(/does not match its build record/);
  });

  it("refuses a bad version, a missing build and a bad seed", async () => {
    await expect(run("aarch64", { version: "latest" })).rejects.toThrow(/not a base-/);
    await expect(run("aarch64")).rejects.toThrow(/does not exist/);
    makeBuild("aarch64");
    await expect(run("aarch64", { keyText: "AAAA" })).rejects.toThrow(/32-byte/);
  });
});

describe("what core does with it", () => {
  let server: Server;
  let base: string;
  beforeEach(async () => {
    server = createServer((req, res) => {
      const file = join(dir, "served", (req.url ?? "").replace(/^\//, ""));
      if (!existsSync(file)) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.end(readFileSync(file));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  it("fetches latest, checks the signature and the hash, and stores the image", async () => {
    makeBuild("aarch64");
    const { manifestPath } = await run("aarch64", { publicBase: base });
    // Lay the files out as they are in the bucket.
    const served = join(dir, "served", "v2", "base-images");
    mkdirSync(join(served, VERSION), { recursive: true });
    mkdirSync(join(served, "latest"), { recursive: true });
    writeFileSync(join(served, VERSION, `${VERSION}-aarch64.img`), IMAGE);
    writeFileSync(join(served, "latest", "manifest-arm64.json"), readFileSync(manifestPath));
    const manifest = await fetchManifest(`${base}/v2/base-images/latest/manifest-arm64.json`, fetch);
    const dest = join(dir, "images", `${manifest.version}.img`);
    await downloadSigned({ asset: manifest, trusted: TRUSTED, fetch, dest });
    expect(readFileSync(dest).equals(IMAGE)).toBe(true);
  });

  it("downloads the compressed copy and unpacks it to the signed image", async () => {
    makeBuild("aarch64");
    const { manifestPath, manifest: made } = await run("aarch64", { publicBase: base });
    expect(made.compressed).toMatchObject({
      url: `${base}/v2/base-images/${VERSION}/${VERSION}-aarch64.img.zst`,
      format: "zstd",
    });
    const served = join(dir, "served", "v2", "base-images", VERSION);
    mkdirSync(served, { recursive: true });
    // Only the compressed copy is served, so the plain image can't have been what arrived.
    writeFileSync(
      join(served, `${VERSION}-aarch64.img.zst`),
      readFileSync(join(dir, "m", `${VERSION}-aarch64.img.zst`)),
    );
    writeFileSync(join(served, "manifest-arm64.json"), readFileSync(manifestPath));
    const manifest = await fetchManifest(`${base}/v2/base-images/${VERSION}/manifest-arm64.json`, fetch);
    const dest = join(dir, "images", `${manifest.version}.img`);
    await downloadSigned({ asset: manifest, trusted: TRUSTED, fetch, dest });
    expect(readFileSync(dest).equals(IMAGE)).toBe(true);
  });

  it("does not store an image whose bytes differ from the signed hash", async () => {
    makeBuild("aarch64");
    const { manifestPath } = await run("aarch64", { publicBase: base });
    const served = join(dir, "served", "v2", "base-images", VERSION);
    mkdirSync(served, { recursive: true });
    writeFileSync(join(served, `${VERSION}-aarch64.img`), randomBytes(IMAGE.length));
    writeFileSync(join(served, "manifest-arm64.json"), readFileSync(manifestPath));
    const manifest = await fetchManifest(`${base}/v2/base-images/${VERSION}/manifest-arm64.json`, fetch);
    const dest = join(dir, "images", "x.img");
    await expect(downloadSigned({ asset: manifest, trusted: TRUSTED, fetch, dest })).rejects.toThrow(
      /damaged/,
    );
    expect(existsSync(dest)).toBe(false);
  });
});

// The fake AWS CLI is a POSIX shell script on the PATH, which Windows can't run; publishing runs from macOS or Linux.
describe.skipIf(process.platform === "win32")("upload with the AWS CLI", () => {
  function fakeAws(existing: boolean) {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "aws.log");
    const script = `#!/bin/sh
echo "$@" >> "${log}"
case "$1 $2" in
  "s3api head-object") exit ${existing ? 0 : 254} ;;
esac
exit 0
`;
    writeFileSync(join(bin, "aws"), script);
    chmodSync(join(bin, "aws"), 0o755);
    return { bin, log };
  }
  const creds = { AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b" };

  it("uploads the image first, the versioned manifest next and latest last", async () => {
    makeBuild("aarch64");
    const { bin, log } = fakeAws(false);
    await run("aarch64", {
      dryRun: false,
      accountId: "acct",
      env: { ...creds, PATH: `${bin}:${process.env.PATH}` },
    });
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const cp = calls.filter((c) => c.startsWith("s3 cp"));
    expect(cp.map((c) => c.split(" ")[3])).toEqual([
      `s3://bkt/v2/base-images/${VERSION}/${VERSION}-aarch64.img`,
      `s3://bkt/v2/base-images/${VERSION}/${VERSION}-aarch64.img.zst`,
      `s3://bkt/v2/base-images/${VERSION}/${VERSION}-aarch64.packages`,
      `s3://bkt/v2/base-images/${VERSION}/manifest-arm64.json`,
      "s3://bkt/v2/base-images/latest/manifest-arm64.json",
    ]);
    expect(
      calls
        .filter((c) => c !== "--version")
        .every((c) => c.includes("--endpoint-url https://acct.r2.cloudflarestorage.com")),
    ).toBe(true);
  });

  it("refuses to replace a published version", async () => {
    makeBuild("aarch64");
    const { bin, log } = fakeAws(true);
    await expect(
      run("aarch64", {
        dryRun: false,
        accountId: "acct",
        env: { ...creds, PATH: `${bin}:${process.env.PATH}` },
      }),
    ).rejects.toThrow(/immutable/);
    expect(readFileSync(log, "utf8")).not.toContain("s3 cp");
  });

  it("needs credentials and an account id", async () => {
    makeBuild("aarch64");
    await expect(run("aarch64", { dryRun: false, env: {} })).rejects.toThrow(/account-id/);
    await expect(run("aarch64", { dryRun: false, accountId: "a", env: {} })).rejects.toThrow(
      /AWS_ACCESS_KEY_ID/,
    );
  });
});
