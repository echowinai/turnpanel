#!/usr/bin/env node
// Builds carry GitHub CLI for native git/gh commands. The upstream release archive and licence are checksum pinned.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export async function bundleGithubCli({ platform, outDir, fetchImpl = fetch, lock }) {
  lock ??= JSON.parse(readFileSync(new URL("../packaging/github-cli.lock.json", import.meta.url), "utf8"));
  const pin = lock.platforms[platform];
  if (!pin || !/^https:\/\//.test(pin.url) || !/^[a-f0-9]{64}$/.test(pin.sha256))
    throw Error("Invalid GitHub CLI release pin");
  const response = await fetchImpl(pin.url);
  if (!response.ok) throw Error(`GitHub CLI download failed (${response.status})`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== pin.sha256)
    throw Error("GitHub CLI checksum mismatch");
  mkdirSync(join(outDir, "bin"), { recursive: true });
  const zip = pin.url.endsWith(".zip");
  const windows = platform.startsWith("win32-");
  const nativeWindowsZip = zip && process.platform === "win32";
  const prefix = new URL(pin.url).pathname
    .split("/")
    .pop()
    .replace(/\.tar\.gz$|\.zip$/, "");
  const scratch = mkdtempSync(join(outDir, ".github-cli-"));
  const archive = join(scratch, zip ? "github-cli.zip" : "github-cli.tar.gz");
  const unpacked = join(scratch, "unpacked");
  const binary = join(outDir, "bin", windows ? "gh.exe" : "gh");
  try {
    writeFileSync(archive, bytes);
    if (nativeWindowsZip) {
      const result = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          [
            "$ErrorActionPreference = 'Stop'",
            "Add-Type -AssemblyName System.IO.Compression.FileSystem",
            "[System.IO.Compression.ZipFile]::ExtractToDirectory($env:GH_BUNDLE_ARCHIVE, $env:GH_BUNDLE_UNPACKED)",
          ].join("; "),
        ],
        {
          encoding: "utf8",
          env: { ...process.env, GH_BUNDLE_ARCHIVE: archive, GH_BUNDLE_UNPACKED: unpacked },
        },
      );
      if (result.status !== 0)
        throw Error(`Could not unpack GitHub CLI ZIP: ${result.error?.message ?? result.stderr.trim()}`);
    }

    const extract = (member) => {
      const entry = windows ? member : `${prefix}/${member}`;
      if (nativeWindowsZip) return readFileSync(join(unpacked, entry));

      let result = spawnSync(
        zip ? "unzip" : "tar",
        zip ? ["-p", archive, entry] : ["-xzOf", archive, entry],
        {
          maxBuffer: 128 * 1024 * 1024,
        },
      );
      if (zip && result.status !== 0)
        result = spawnSync("tar", ["-xOf", archive, entry], { maxBuffer: 128 * 1024 * 1024 });
      if (result.status !== 0)
        throw Error(
          `Could not extract ${entry} from GitHub CLI: ${result.error?.message ?? result.stderr.toString().trim()}`,
        );
      return result.stdout;
    };
    writeFileSync(binary, extract(windows ? "bin/gh.exe" : "bin/gh"), { mode: 0o755 });
    chmodSync(binary, 0o755);
    writeFileSync(`${binary}.LICENSE`, extract("LICENSE"));
    if (platform === `${process.platform}-${process.arch}`) {
      const result = spawnSync(binary, ["--version"], { encoding: "utf8" });
      if (result.status !== 0 || !result.stdout.includes(`gh version ${lock.version} `))
        throw Error("GitHub CLI version check failed");
    }
    return binary;
  } catch (error) {
    rmSync(binary, { force: true });
    throw error;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({ options: { platform: { type: "string" }, out: { type: "string" } } });
  if (!values.platform || !values.out)
    throw Error("usage: bundle-github-cli.mjs --platform linux-arm64 --out <dir>");
  await bundleGithubCli({ platform: values.platform, outDir: values.out });
}
