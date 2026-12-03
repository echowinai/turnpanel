import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { downloadSigned, parseSignedAsset, signAsset, verifyAsset } from "./signed-download.js";

const signer = generateKeyPairSync("ed25519");
const publicKey = signer.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
const trusted = [{ keyId: "k1", publicKey }];
const bytes = Buffer.from("a program, as bytes".repeat(500));
const sha = createHash("sha256").update(bytes).digest("hex");
const asset = (over: Partial<Parameters<typeof signAsset>[0]> = {}) =>
  signAsset(
    { name: "tunnel-addon", version: "1.0.0", url: "https://example.org/a.bin", sha256: sha, ...over },
    { keyId: "k1", privateKey: signer.privateKey },
  );
const serve =
  (body: Buffer): typeof fetch =>
  async () =>
    new Response(body, { headers: { "content-length": String(body.length) } });

describe("verifyAsset", () => {
  it("accepts a signature from a trusted key", () => {
    expect(() => verifyAsset(asset(), trusted)).not.toThrow();
  });
  it("refuses everything when the build ships no key", () => {
    expect(() => verifyAsset(asset(), [])).toThrow(/no signing key/);
  });
  it("refuses a manifest changed after signing, a key it doesn't know and another signer's key", () => {
    expect(() => verifyAsset({ ...asset(), version: "9.9.9" }, trusted)).toThrow(/signature/);
    expect(() => verifyAsset({ ...asset(), keyId: "other" }, trusted)).toThrow(/signature/);
    const other = generateKeyPairSync("ed25519");
    const forged = signAsset(
      { name: "tunnel-addon", version: "1.0.0", url: "https://example.org/a.bin", sha256: sha },
      { keyId: "k1", privateKey: other.privateKey },
    );
    expect(() => verifyAsset(forged, trusted)).toThrow(/signature/);
  });
});

describe("downloadSigned", () => {
  it("writes the file only after the hash matches, and reports progress", async () => {
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "bin", "addon");
    const seen: number[] = [];
    await downloadSigned({
      asset: asset(),
      trusted,
      fetch: serve(bytes),
      dest,
      onProgress: (n) => seen.push(n),
    });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(seen.at(-1)).toBe(bytes.length);
  });

  it("keeps what arrived when the connection drops, and asks for only the rest the next time", async () => {
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "addon");
    const half = Math.floor(bytes.length / 2);
    const ranges: (string | null)[] = [];
    let calls = 0;
    const flaky: typeof fetch = async (_url, init) => {
      calls += 1;
      ranges.push(new Headers(init?.headers).get("range"));
      if (calls === 1) {
        // Half the file, then the connection drops.
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(bytes.subarray(0, half));
          },
          pull(c) {
            c.error(new TypeError("fetch failed"));
          },
        });
        return new Response(body, { headers: { "content-length": String(bytes.length) } });
      }
      const from = Number(/bytes=(\d+)-/.exec(ranges.at(-1) ?? "")?.[1] ?? 0);
      const rest = bytes.subarray(from);
      return new Response(rest, { status: 206, headers: { "content-length": String(rest.length) } });
    };
    await expect(downloadSigned({ asset: asset(), trusted, fetch: flaky, dest })).rejects.toThrow(
      /fetch failed/,
    );
    expect(existsSync(dest)).toBe(false);
    const seen: number[] = [];
    await downloadSigned({ asset: asset(), trusted, fetch: flaky, dest, onProgress: (n) => seen.push(n) });
    // What arrived before the drop is on the disk (as much of it as was written), so only the rest is asked for.
    const resumedFrom = Number(/bytes=(\d+)-/.exec(ranges[1] ?? "")?.[1]);
    expect(ranges[0]).toBeNull();
    expect(resumedFrom).toBeGreaterThan(0);
    expect(resumedFrom).toBeLessThanOrEqual(half);
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(seen[0]).toBe(resumedFrom);
    expect(existsSync(`${dest}.download`)).toBe(false);
  });

  it("starts again from the beginning when the server sends the whole file instead of the rest", async () => {
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "addon");
    let calls = 0;
    const flaky: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(bytes.subarray(0, 100));
          },
          pull(c) {
            c.error(new TypeError("fetch failed"));
          },
        });
        return new Response(body);
      }
      return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
    };
    await expect(downloadSigned({ asset: asset(), trusted, fetch: flaky, dest })).rejects.toThrow();
    await downloadSigned({ asset: asset(), trusted, fetch: flaky, dest });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
  });

  it("discards bytes that don't match the signed hash", async () => {
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "addon");
    await expect(
      downloadSigned({ asset: asset(), trusted, fetch: serve(Buffer.from("tampered")), dest }),
    ).rejects.toThrow(/damaged/);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  it("never downloads when the signature is wrong", async () => {
    let fetched = false;
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "addon");
    await expect(
      downloadSigned({
        asset: { ...asset(), sha256: "0".repeat(64) },
        trusted,
        fetch: async () => {
          fetched = true;
          return new Response(bytes);
        },
        dest,
      }),
    ).rejects.toThrow(/signature/);
    expect(fetched).toBe(false);
  });
});

describe("a compressed copy (base-image.md section 5)", () => {
  const packed = zstdCompressSync(bytes);
  const withCopy = (over: Record<string, unknown> = {}) => ({
    ...asset({ size: bytes.length }),
    compressed: {
      url: "https://example.org/a.bin.zst",
      format: "zstd" as const,
      size: packed.length,
      ...over,
    },
  });
  /** Serves the compressed copy at its address and the plain file elsewhere, and records what was asked for. */
  const both = (copy: Buffer | null) => {
    const asked: string[] = [];
    const doFetch = (async (url: string) => {
      asked.push(url);
      if (url.endsWith(".zst"))
        return copy
          ? new Response(copy, { headers: { "content-length": String(copy.length) } })
          : new Response(null, { status: 404 });
      return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
    }) as typeof fetch;
    return { asked, doFetch };
  };

  it("downloads the copy, unpacks it as it arrives, and checks the signed hash of what it unpacked to", async () => {
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "base.img");
    const { asked, doFetch } = both(packed);
    const seen: [number, number | null][] = [];
    await downloadSigned({
      asset: withCopy(),
      trusted,
      fetch: doFetch,
      dest,
      onProgress: (n, t) => seen.push([n, t]),
    });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(asked).toEqual(["https://example.org/a.bin.zst"]);
    // Progress is what came over the network, out of the compressed size.
    expect(seen.at(-1)).toEqual([packed.length, packed.length]);
  });

  it("falls back to the plain file when the copy is missing", async () => {
    const dest = join(mkdtempSync(join(tmpdir(), "tp-dl-")), "base.img");
    const { asked, doFetch } = both(null);
    await downloadSigned({ asset: withCopy(), trusted, fetch: doFetch, dest });
    expect(readFileSync(dest).equals(bytes)).toBe(true);
    expect(asked).toEqual(["https://example.org/a.bin.zst", "https://example.org/a.bin"]);
  });

  it("refuses a copy that unpacks to other bytes, or past the signed size, and keeps nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-dl-"));
    const other = both(zstdCompressSync(Buffer.from("tampered".repeat(100))));
    await expect(
      downloadSigned({ asset: withCopy(), trusted, fetch: other.doFetch, dest: join(dir, "a.img") }),
    ).rejects.toThrow(/arrived damaged/);
    const bomb = both(zstdCompressSync(Buffer.alloc(bytes.length * 50)));
    await expect(
      downloadSigned({ asset: withCopy(), trusted, fetch: bomb.doFetch, dest: join(dir, "b.img") }),
    ).rejects.toThrow(/larger than its signed size/);
    expect(existsSync(join(dir, "a.img")) || existsSync(join(dir, "b.img"))).toBe(false);
    expect(existsSync(join(dir, "a.img.part")) || existsSync(join(dir, "b.img.part"))).toBe(false);
  });

  it("reads the copy from a manifest, and leaves out one in a form it can't unpack", () => {
    const signed = asset({ size: bytes.length });
    expect(
      parseSignedAsset({ ...signed, compressed: { url: "u.zst", format: "zstd", size: 3 } }).compressed,
    ).toEqual({
      url: "u.zst",
      format: "zstd",
      size: 3,
    });
    expect(
      parseSignedAsset({ ...signed, compressed: { url: "u.xz", format: "xz" } }).compressed,
    ).toBeUndefined();
  });
});
