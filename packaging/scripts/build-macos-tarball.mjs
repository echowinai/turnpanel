#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const version = process.argv[2];
if (!version || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version))
  throw new Error("Give a release version.");
if (process.platform !== "darwin" || process.arch !== "arm64")
  throw new Error("Build on Apple-silicon macOS.");
const name = `turnpanel-${version}-darwin-arm64`;
const stage = resolve("dist/stage", name);
mkdirSync(stage, { recursive: true });
const run = (command, args) => {
  const out = spawnSync(command, args, { stdio: "inherit" });
  if (out.status !== 0) throw new Error(`${command} failed (${out.status})`);
};
run(process.execPath, [
  "packaging/scripts/stage-macos.mjs",
  "--target",
  "darwin-arm64",
  "--out",
  stage,
  "--cache",
  "dist/cache/macos",
  "--build-vmm",
  "--krunfw-lib",
  "dist/libkrunfw/lib",
]);
copyFileSync("packaging/macos/install.sh", join(stage, "install.sh"));
function walk(dir, prefix = "") {
  return readdirSync(dir).flatMap((name) => {
    const file = join(dir, name),
      rel = prefix + name;
    return statSync(file).isDirectory() ? walk(file, `${rel}/`) : [rel];
  });
}
const files = walk(stage)
  .filter((name) => name !== "SHA256SUMS")
  .sort();
writeFileSync(
  join(stage, "SHA256SUMS"),
  files
    .map(
      (name) =>
        `${createHash("sha256")
          .update(readFileSync(join(stage, name)))
          .digest("hex")}  ${name}\n`,
    )
    .join(""),
);
run("tar", ["-czf", resolve("dist", `${name}.tar.gz`), "-C", resolve("dist/stage"), name]);
