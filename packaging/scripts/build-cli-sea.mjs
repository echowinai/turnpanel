#!/usr/bin/env node
// Builds the turnpanel CLI as a single executable with Node's single executable applications
// (docs/specs/cli.md section 6). Run it on the OS you are building for, after `pnpm build`:
//
//   node packaging/scripts/build-cli-sea.mjs [--out dist/cli/turnpanel] [--version 1.2.3]
//
// Steps: bundle apps/cli with esbuild into one ES module, make a SEA blob, copy the running node
// binary and inject the blob with postject. Release signing (codesign, Authenticode) happens in the
// release workflow afterwards.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const win = process.platform === "win32";
const out = resolve(flag("--out", join(root, "dist/cli", win ? "turnpanel.exe" : "turnpanel")));
const version =
  flag("--version") ??
  JSON.parse(readFileSync(join(root, "apps/cli/package.json"), "utf8")).version ??
  "0.0.0";

// esbuild is a dependency of apps/server; resolve it from there rather than adding a second copy.
const esbuild = createRequire(join(root, "apps/server/package.json"))("esbuild");

const work = mkdtempSync(join(tmpdir(), "turnpanel-sea-"));
const bundle = join(work, "turnpanel.mjs");

await esbuild.build({
  entryPoints: [join(root, "apps/cli/src/main.ts")],
  outfile: bundle,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  minify: true,
  legalComments: "none",
  // The CLI has top-level await, so the bundle stays an ES module. A SEA entry must be CommonJS on
  // Node 24, so a tiny launcher imports the bundle (shipped as a SEA asset) through a data: URL.
  // import.meta.url is a data: URL when the bundle is loaded by the launcher below, so require is made from the executable.
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(process.execPath);" },
  plugins: [
    {
      // A single file has no package.json beside it, so the version is baked in at build time.
      name: "cli-version",
      setup(build) {
        build.onLoad({ filter: /apps[\\/]cli[\\/]src[\\/]version\.ts$/ }, () => ({
          contents: `export function cliVersion(){return ${JSON.stringify(version)};}`,
          loader: "ts",
        }));
      },
    },
  ],
});

const launcher = join(work, "launcher.cjs");
writeFileSync(
  launcher,
  `const sea = require("node:sea");
const code = Buffer.from(sea.getRawAsset("turnpanel.mjs")).toString("base64");
import("data:text/javascript;base64," + code).catch((err) => {
  console.error("turnpanel could not start: " + (err && err.message ? err.message : err));
  process.exit(1);
});
`,
);
const blob = join(work, "sea-prep.blob");
const config = join(work, "sea-config.json");
writeFileSync(
  config,
  JSON.stringify({
    main: launcher,
    output: blob,
    assets: { "turnpanel.mjs": bundle },
    disableExperimentalSEAWarning: true,
  }),
);
execFileSync(process.execPath, ["--experimental-sea-config", config], { stdio: "inherit" });

mkdirSync(dirname(out), { recursive: true });
copyFileSync(process.execPath, out);
if (!win) chmodSync(out, 0o755);
if (process.platform === "darwin")
  execFileSync("codesign", ["--remove-signature", out], { stdio: "inherit" });
// node.exe carries its publisher's Authenticode signature. Injecting the blob leaves that signature pointing at bytes
// that changed, and signtool then refuses to sign the result (0x800700C1), so it is removed first.
if (win) execFileSync(signtool(), ["remove", "/s", out], { stdio: "inherit" });

const postject = [
  "--yes",
  "postject@1.0.0-alpha.6",
  out,
  "NODE_SEA_BLOB",
  blob,
  "--sentinel-fuse",
  "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
];
if (process.platform === "darwin") postject.push("--macho-segment-name", "NODE_SEA");
// Run the standalone injector outside the pnpm workspace.
execFileSync(win ? "npx.cmd" : "npx", postject, { cwd: work, stdio: "inherit", shell: win });
// Ad hoc signature so it runs on Apple silicon; the release workflow signs it ad hoc again and checks it.
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", out], { stdio: "inherit" });

console.log(`built ${out} (version ${version})`);

/** signtool.exe from the newest Windows SDK, or from PATH. */
function signtool() {
  const kits = join(
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Windows Kits",
    "10",
    "bin",
  );
  const versions = existsSync(kits)
    ? readdirSync(kits)
        .filter((v) => /^10\./.test(v) && existsSync(join(kits, v, "x64", "signtool.exe")))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    : [];
  const newest = versions.at(-1);
  return newest ? join(kits, newest, "x64", "signtool.exe") : "signtool.exe";
}
