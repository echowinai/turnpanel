#!/usr/bin/env node
// Deploys the built server, CLI and UI into one install prefix (docs/specs/distribution.md section 1):
//
//   node packaging/scripts/deploy-app.mjs <prefix> [--hoisted]
//
// Run after `pnpm build`. Writes <prefix>/server (production node_modules), <prefix>/cli (the same) and
// <prefix>/ui/dist. Linux and macOS server tarballs both use it, so the layout has one owner.
//
// --hoisted installs a flat node_modules tree for a self-contained, relocatable artifact.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function pnpm(args) {
  const r = spawnSync("pnpm", args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
  if (r.status !== 0) throw new Error(`pnpm ${args.join(" ")} failed (${r.status ?? r.error?.message})`);
}

/**
 * What a deployed server loads at runtime only (by path, or with import.meta.resolve), so no build step notices when
 * it is missing. pi and TurnPanel's pi extension once shipped as dev dependencies, which `--prod` drops, and every
 * job in a space on the host failed.
 */
export const RUNTIME_FILES = [
  "server/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
  "server/node_modules/@turnpanel/pi-extension/src/index.ts",
  // The renderer that draws the organization's logo as the installed app's icons (screens.md section 7).
  "server/node_modules/@resvg/resvg-wasm/index_bg.wasm",
];

/** Fails the build when a deployed prefix is missing a file the server loads at runtime. */
export function checkDeployed(prefix) {
  const missing = RUNTIME_FILES.filter((f) => !existsSync(join(prefix, f)));
  if (missing.length > 0)
    throw new Error(
      `The deployed server is missing ${missing.join(", ")}. Its package must be in apps/server's dependencies, not devDependencies.`,
    );
}

/**
 * Packages the prune leaves whole: TurnPanel's own, which spaces and app builds read as they ship, and pi, which
 * reads its own README and docs to answer questions about itself.
 */
const KEEP_WHOLE = ["@turnpanel", "@earendil-works/pi-coding-agent"];

/** Files nothing reads at runtime: type declarations and source maps (the server's own dist is not touched). */
const DEAD_FILE = /\.(d\.[cm]?ts|map)$/;

/** Remove unused declarations and maps without following pnpm store links. */
export function pruneDeployed(nodeModules) {
  let removed = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const rel = path.split(sep).join("/");
      if (KEEP_WHOLE.some((p) => rel.endsWith(`/node_modules/${p}`))) continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && DEAD_FILE.test(entry.name)) {
        rmSync(path);
        removed++;
      }
    }
  };
  walk(nodeModules);
  return removed;
}

/** A source allowlist keeps installed environments, recordings and downloaded models out of releases. */
export function deployLocalVoice(prefix) {
  const source = join(root, "scripts/local-voice");
  const dest = join(prefix, "server/local-voice");
  const files = [
    "LICENSE.apache",
    "LICENSE.silero",
    "NOTICE",
    "README.md",
    "SHA256SUMS",
    "setup.sh",
    "platform.sh",
    "runtime.sh",
    "run.sh",
    "catalogue.mjs",
    "requirements.txt",
    "silero-requirements.txt",
    "trelis-requirements.txt",
    "cpu-requirements.txt",
    "cuda12-requirements.txt",
    "cuda13-requirements.txt",
    "worker.py",
    "soprano.py",
    "speech_detector.py",
    "speech_guard.py",
    "trelis/__init__.py",
    "trelis/aoife.npz",
    "trelis/convert.py",
    "trelis/en_spoken_normalizer.py",
    "trelis/engine.py",
    "trelis/model.py",
    "timeline.mjs",
    "test_setup.py",
    "test_soprano.py",
    "test_speech_detector.py",
    "test_trelis.py",
  ];
  mkdirSync(join(dest, "trelis"), { recursive: true });
  for (const file of files) cpSync(join(source, file), join(dest, file));
}

/** Deploys server, cli and ui under `prefix`. */
export function deployApp(prefix, { hoisted = false } = {}) {
  const abs = resolve(prefix);
  for (const name of ["server", "cli", "ui"]) rmSync(join(abs, name), { recursive: true, force: true });
  mkdirSync(abs, { recursive: true });
  const flags = hoisted ? ["--config.node-linker=hoisted"] : [];
  for (const [pkg, dir] of [
    ["@turnpanel/server", "server"],
    ["@turnpanel/cli", "cli"],
  ]) {
    pnpm(["--filter", pkg, "--prod", ...flags, "deploy", join(abs, dir)]);
    pruneDeployed(join(abs, dir, "node_modules"));
  }
  const ui = join(root, "apps/ui/dist");
  if (!existsSync(ui)) throw new Error("apps/ui/dist is missing. Run `pnpm build` first.");
  mkdirSync(join(abs, "ui"), { recursive: true });
  cpSync(ui, join(abs, "ui/dist"), { recursive: true });
  if (process.platform !== "win32") deployLocalVoice(abs);
  checkDeployed(abs);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [prefix, ...rest] = process.argv.slice(2);
  if (!prefix) {
    console.error("usage: deploy-app.mjs <prefix> [--hoisted]");
    process.exit(2);
  }
  if (rest.includes("--voice-only")) deployLocalVoice(prefix);
  else deployApp(prefix, { hoisted: rest.includes("--hoisted") });
}
