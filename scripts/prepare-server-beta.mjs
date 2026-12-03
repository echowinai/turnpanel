import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function prepareServerBeta(manifest, version, base) {
  const match = /^(\d+\.\d+\.\d+)-nightly\.([1-9]\d*)$/.exec(version);
  if (!match || manifest.version !== version || manifest.channel !== "nightly") {
    throw new Error("Choose an exact published Server Edition nightly.");
  }
  const prefix = new URL(`v2/server/${version}/`, `${base.replace(/\/+$/, "")}/`);
  if (prefix.protocol !== "https:") throw new Error("Expected an HTTPS release base.");
  for (const [platform, rawArch] of [
    ["linux-x64", "x86-64"],
    ["linux-arm64", "arm64"],
    ["darwin-arm64", null],
  ]) {
    const asset = manifest.assets?.[platform];
    const file = `turnpanel-${version}-${platform}.tar.gz`;
    if (
      asset?.file !== file ||
      asset.url !== new URL(file, prefix).href ||
      !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      asset.bytes < 1
    ) {
      throw new Error(`Invalid or missing Server tarball for ${platform}.`);
    }
    if (!rawArch) continue;
    const raw = `turnpanel-${version}-${rawArch}.raw`;
    const ext = asset.sysext;
    if (
      ext?.file !== raw ||
      ext.url !== new URL(raw, prefix).href ||
      !/^[a-f0-9]{128}$/.test(ext.sha512) ||
      !Number.isSafeInteger(ext.bytes) ||
      ext.bytes < 1
    ) {
      throw new Error(`Invalid or missing system extension for ${platform}.`);
    }
  }
  if (typeof manifest.baseImage !== "string" || !manifest.baseImage)
    throw new Error("Missing base image pin.");
  return { ...manifest, channel: "beta", displayVersion: `${match[1]}-beta.${match[2]}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, base, file] = process.argv.slice(2);
  if (!/^\d+\.\d+\.\d+-nightly\.[1-9]\d*$/.test(version)) {
    throw new Error("Choose an exact published Server Edition nightly.");
  }
  if (file)
    console.log(JSON.stringify(prepareServerBeta(JSON.parse(readFileSync(file, "utf8")), version, base)));
}
