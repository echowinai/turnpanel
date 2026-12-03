import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error build script intentionally uses JavaScript
import { bundleGithubCli } from "./bundle-github-cli.mjs";

it("refuses corrupt CLI archives before extracting or executing them", async () => {
  const directory = mkdtempSync(join(tmpdir(), "github-cli-bundle-"));
  try {
    const bytes = Buffer.from("fictional corrupt archive");
    await expect(
      bundleGithubCli({
        platform: "linux-arm64",
        outDir: directory,
        lock: {
          version: "2.97.0",
          platforms: {
            "linux-arm64": {
              url: "https://example.org/gh.tar.gz",
              sha256: createHash("sha256").update("expected").digest("hex"),
            },
          },
        },
        fetchImpl: async () => new Response(bytes),
      }),
    ).rejects.toThrow("checksum mismatch");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("pins the CLI and license distribution for all supported server platforms", () => {
  const lock = JSON.parse(
    readFileSync(new URL("../packaging/github-cli.lock.json", import.meta.url), "utf8"),
  ) as { version: string; platforms: Record<string, { url: string; sha256: string }> };
  expect(Object.keys(lock.platforms).sort()).toEqual([
    "darwin-arm64",
    "linux-arm64",
    "linux-x64",
    "win32-x64",
  ]);
  for (const value of Object.values(lock.platforms)) {
    expect(value.url).toContain(`/v${lock.version}/gh_${lock.version}_`);
    expect(value.sha256).toMatch(/^[a-f0-9]{64}$/);
  }
});
