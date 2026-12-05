import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain script with no types
import { bundleRestic, readLock } from "./bundle-restic.mjs";

const lockText = readFileSync(new URL("../packaging/restic.lock.json", import.meta.url), "utf8");

describe("bundle-restic", () => {
  it("pins restic 0.20.0 for every platform a build ships", () => {
    const lock = readLock(lockText);
    expect(lock.version).toBe("0.20.0");
    expect(Object.keys(lock.platforms).sort()).toEqual([
      "darwin-arm64",
      "linux-arm64",
      "linux-x64",
      "win32-x64",
    ]);
    expect(() =>
      readLock('{"version":"0.19.1","platforms":{"linux-x64":{"url":"http://x/0.19.1","sha256":"00"}}}'),
    ).toThrow(/https/);
  });

  it("writes the checked binary and refuses one whose checksum doesn't match", async () => {
    const archive = Buffer.from("a fictional archive");
    const sha = createHash("sha256").update(archive).digest("hex");
    const lock = {
      version: "0.19.1",
      platforms: { "linux-x64": { url: "https://example.test/restic_0.19.1_linux_amd64.bz2", sha256: sha } },
    };
    const out = mkdtempSync(join(tmpdir(), "tp-bundle-restic-"));
    const fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => archive });
    const binary = '#!/bin/sh\n[ "$1" = version ] && printf "restic 0.19.1\\n"\n';
    const done = await bundleRestic({
      platform: "linux-x64",
      lock,
      outDir: out,
      fetch,
      unpackWith: () => Buffer.from(binary),
    });
    expect(readFileSync(done.binary, "utf8")).toBe(binary);
    const bad = {
      ...lock,
      platforms: { "linux-x64": { ...lock.platforms["linux-x64"], sha256: "0".repeat(64) } },
    };
    await expect(
      bundleRestic({
        platform: "linux-x64",
        lock: bad,
        outDir: out,
        fetch,
        unpackWith: () => Buffer.from("x"),
      }),
    ).rejects.toThrow(/Not using it/);
  });
});
