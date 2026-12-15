#!/usr/bin/env node
// Stages the Apple-silicon Server Edition tarball after pnpm build.
// Bundles Node, server/UI/CLI, embedding-only llama.cpp, restic, and the macOS VM runtime.
// The signed add-on is staged separately and preserved here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { bundleGithubCli } from "../../scripts/bundle-github-cli.mjs";
import { bundleRestic, readLock } from "../../scripts/bundle-restic.mjs";
import { deployApp } from "./deploy-app.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Everything downloaded is pinned here. Bump a pin and its checksum together. */
export const PINS = {
  node: { version: "24.24.0" }, // checksums come from nodejs.org's SHASUMS256.txt. 24.22.1 or later: CVE-2026-111497 (Brotli)
  llama: {
    tag: "b11765", // the same tag packaging/docker/Dockerfile builds from
    assets: {
      "darwin-arm64": {
        file: "llama-b11765-bin-macos-arm64.tar.gz",
        sha256: "411350ac7aa943907db7867b3b3a112166f60d7dc9748c7f7528f3e5f223a4f2",
      },
    },
  },
};

const TARGETS = ["darwin-arm64"];

function log(msg) {
  console.log(`stage-macos: ${msg}`);
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status ?? r.error?.message})`);
}

function capture(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr || r.error?.message}`);
  return r.stdout;
}

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function download(url, dest, expected) {
  if (existsSync(dest) && sha256(dest) === expected) return dest;
  log(`downloading ${url}`);
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  const got = sha256(dest);
  if (got !== expected) {
    rmSync(dest, { force: true });
    throw new Error(`${basename(dest)} has SHA-256 ${got}, expected ${expected}. Not using it.`);
  }
  return dest;
}

function extract(archive, into) {
  mkdirSync(into, { recursive: true });
  run("tar", ["-xzf", archive, "-C", into]);
}

function freshDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
}

function walk(dir, visit) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    visit(p, lstatSync(p));
    if (lstatSync(p).isDirectory()) walk(p, visit);
  }
}

// ---------------------------------------------------------------------------------------------- pieces

async function stageNode(out, cache, target) {
  const v = PINS.node.version;
  const stem = `node-v${v}-${target}`;
  const file = `${stem}.tar.gz`;
  const sums = await fetch(`https://nodejs.org/dist/v${v}/SHASUMS256.txt`);
  if (!sums.ok) throw new Error(`nodejs.org SHASUMS256.txt answered ${sums.status}`);
  const line = (await sums.text()).split("\n").find((l) => l.trim().endsWith(`  ${file}`));
  if (!line) throw new Error(`SHASUMS256.txt for Node ${v} has no ${file}`);
  const archive = await download(
    `https://nodejs.org/dist/v${v}/${file}`,
    join(cache, file),
    line.split(/\s+/)[0],
  );
  const tmp = join(cache, `${stem}.x`);
  freshDir(tmp);
  extract(archive, tmp);
  const dir = join(out, "node");
  freshDir(dir);
  // npm accompanies Node so host agents can install without a separate system runtime.
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(tmp, stem, "bin/node"), join(dir, "bin/node"));
  chmodSync(join(dir, "bin/node"), 0o755);
  cpSync(join(tmp, stem, "lib/node_modules/npm"), join(dir, "lib/node_modules/npm"), {
    recursive: true,
    dereference: true,
  });
  // Keep npm launchers relative to the bundled Node runtime.
  for (const [name, cli] of [
    ["npm", "npm-cli.js"],
    ["npx", "npx-cli.js"],
  ]) {
    writeFileSync(
      join(dir, "bin", name),
      `#!/bin/sh\nexec "$(dirname "$0")/node" "$(dirname "$0")/../lib/node_modules/npm/bin/${cli}" "$@"\n`,
    );
    chmodSync(join(dir, "bin", name), 0o755);
  }
  copyFileSync(join(tmp, stem, "LICENSE"), join(dir, "LICENSE"));
  log(`node ${v} for ${target}`);
}

/** Remove unused package executable links; preserve runtime library links. */
function tidyServerTree(out) {
  for (const part of ["server", "cli"]) {
    // node_modules/.bin only holds symlinks to scripts that nothing here runs.
    const bins = [];
    walk(join(out, part), (p, st) => {
      if (st.isDirectory() && basename(p) === ".bin" && p.includes("node_modules")) bins.push(p);
    });
    for (const p of bins) rmSync(p, { recursive: true, force: true });
  }
}

function writeLaunchers(out) {
  const bin = join(out, "bin");
  mkdirSync(bin, { recursive: true });
  const file = join(bin, "turnpanel");
  // shellcheck-style note: $0 and $@ belong to the launcher being written, not to this script. It follows a link
  // to itself first (one on PATH), by hand, since macOS before 12.3 has no readlink -f.
  writeFileSync(
    file,
    '#!/bin/sh\np="$0"\nwhile [ -L "$p" ]; do l="$(readlink "$p")"; case "$l" in /*) p="$l" ;; *) p="$(dirname "$p")/$l" ;; esac; done\nhere="$(dirname "$p")"\nexec "$here/../node/bin/node" "$here/../cli/dist/main.js" "$@"\n',
  );
  chmodSync(file, 0o755);
}

async function stageLlama(out, cache, target) {
  const asset = PINS.llama.assets[target];
  const archive = await download(
    `https://github.com/ggml-org/llama.cpp/releases/download/${PINS.llama.tag}/${asset.file}`,
    join(cache, asset.file),
    asset.sha256,
  );
  const tmp = join(cache, `${asset.file}.x`);
  freshDir(tmp);
  extract(archive, tmp);
  // Release archives use a versioned directory; older archives use build/bin.
  const top = join(tmp, `llama-${PINS.llama.tag}`);
  const src = existsSync(top) ? top : existsSync(join(tmp, "build/bin")) ? join(tmp, "build/bin") : tmp;
  const server = join(src, "llama-server");
  if (!existsSync(server)) throw new Error(`${asset.file} has no llama-server`);
  const bin = join(out, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of readdirSync(src)) {
    const keep = name === "llama-server" || name.endsWith(".dylib") || /^ggml-.*\.(metal|h)$/.test(name);
    if (keep) {
      const source = join(src, name);
      if (lstatSync(source).isSymbolicLink()) symlinkSync(readlinkSync(source), join(bin, name));
      else copyFileSync(source, join(bin, name));
    }
  }
  if (existsSync(join(src, "LICENSE"))) copyFileSync(join(src, "LICENSE"), join(bin, "llama-server.LICENSE"));
  chmodSync(join(bin, "llama-server"), 0o755);
  log(`llama-server ${PINS.llama.tag}`);
}

/** restic for backups (backups.md section 2): its own release binary, checked against packaging/restic.lock.json. */
async function stageRestic(out, cache, target) {
  const lock = readLock(readFileSync(join(root, "packaging/restic.lock.json"), "utf8"));
  const done = await bundleRestic({ platform: target, lock, outDir: out, cacheDir: join(cache, "restic") });
  if (target.startsWith("darwin")) adhocSign(done.binary);
  log(`restic ${done.version}`);
}

function adhocSign(file, entitlements) {
  const args = ["--force", "--sign", "-"];
  if (entitlements) args.push("--entitlements", entitlements);
  run("codesign", [...args, file]);
}

/** Resolves one install name a Mach-O file lists to a real file, or undefined for system libraries. */
function resolveDylib(name, fromDir, searchDirs) {
  if (name.startsWith("/usr/lib/") || name.startsWith("/System/")) return undefined;
  if (name.startsWith("/")) {
    if (existsSync(name)) return name;
    throw new Error(`${name} is not installed`);
  }
  const leaf = basename(name);
  for (const dir of [fromDir, ...searchDirs]) if (existsSync(join(dir, leaf))) return join(dir, leaf);
  throw new Error(`can't find ${name} (needed by a library in ${fromDir})`);
}

/**
 * Copies libkrun and libkrunfw into <out>/lib along with every non-system library they link, and rewrites install
 * names so the copies load each other from their own folder. Returns the file names written.
 */
function bundleDylibs(out, krunPrefix, krunfwLib) {
  const libDirs = [
    ...(krunfwLib ? [krunfwLib] : []),
    join(krunPrefix, "lib"),
    join(krunPrefix, "..", "libkrunfw", "lib"),
  ].map((d) => resolve(d));
  if (krunfwLib && !existsSync(join(krunfwLib, "libkrunfw.5.dylib")))
    throw new Error(
      `--krunfw-lib ${krunfwLib} has no libkrunfw.5.dylib (packaging/scripts/build-libkrunfw.sh)`,
    );
  const lib = join(out, "lib");
  freshDir(lib);
  const queue = ["libkrun.1.dylib", "libkrunfw.5.dylib"].map((n) => {
    const hit = libDirs.map((d) => join(d, n)).find(existsSync);
    if (!hit)
      throw new Error(
        `${n} was not found in ${libDirs.join(" or ")}. Install libkrun (apps/vmm/README.md) or pass --krun-prefix.`,
      );
    return hit;
  });
  const done = new Map(); // leaf name -> copied path
  while (queue.length) {
    const src = queue.shift();
    const leaf = basename(src);
    if (done.has(leaf)) continue;
    const dest = join(lib, leaf);
    copyFileSync(src, dest);
    chmodSync(dest, 0o755);
    done.set(leaf, dest);
    const lines = capture("otool", ["-L", dest])
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split(" (")[0])
      .filter(Boolean);
    run("install_name_tool", ["-id", `@rpath/${leaf}`, dest]);
    for (const dep of lines) {
      const real = resolveDylib(dep, dirname(src), [...libDirs, "/opt/homebrew/lib", "/usr/local/lib"]);
      if (!real || basename(dep) === leaf) continue;
      run("install_name_tool", ["-change", dep, `@loader_path/${basename(real)}`, dest]);
      queue.push(real);
    }
  }
  for (const dest of done.values()) adhocSign(dest);
  return [...done.keys()];
}

function stageVmm(out, opts) {
  const vmmDir = join(root, "apps/vmm");
  const built = join(vmmDir, "dist/turnpanel-vmm");
  if (!existsSync(built) || opts.buildVmm) {
    if (!opts.buildVmm)
      throw new Error("apps/vmm/dist/turnpanel-vmm is missing. Run apps/vmm/build.sh or pass --build-vmm.");
    run("bash", [join(vmmDir, "build.sh")], {
      env: { ...process.env, ...(opts.krunLib ? { LIBKRUN_LIB_DIR: opts.krunLib } : {}) },
    });
  }
  const bin = join(out, "bin");
  mkdirSync(bin, { recursive: true });
  copyFileSync(built, join(bin, "turnpanel-vmm"));
  chmodSync(join(bin, "turnpanel-vmm"), 0o755);
  // The vmm links @rpath/libkrun.1.dylib; its rpaths must reach <exe>/../lib.
  const rpaths = capture("otool", ["-l", join(bin, "turnpanel-vmm")]);
  if (!rpaths.includes("@executable_path/../lib"))
    throw new Error(
      "turnpanel-vmm has no @executable_path/../lib rpath, so it would not find the bundled libkrun.",
    );
  adhocSign(join(bin, "turnpanel-vmm"), join(vmmDir, "entitlements.plist"));
  const entitlements = spawnSync("codesign", ["-d", "--entitlements", "-", join(bin, "turnpanel-vmm")], {
    encoding: "utf8",
  });
  if (!`${entitlements.stdout}${entitlements.stderr}`.includes("com.apple.security.hypervisor"))
    throw new Error("turnpanel-vmm lost its hypervisor entitlement while signing.");
  log("turnpanel-vmm signed ad hoc with the hypervisor entitlement");
}

function stageGuest(out) {
  const file = join(root, "apps/guest-agent/dist/tp-guest-linux-arm64");
  if (!existsSync(file)) run("make", ["-C", join(root, "apps/guest-agent"), "linux-arm64"]);
  copyFileSync(file, join(out, "bin/tp-guest-linux-arm64"));
  chmodSync(join(out, "bin/tp-guest-linux-arm64"), 0o755);
  log("tp-guest-linux-arm64");
}

function stageGvproxy(out, explicit) {
  let file = explicit;
  if (!file) {
    const brew = spawnSync("brew", ["--prefix", "gvproxy"], { encoding: "utf8" });
    file = brew.status === 0 ? join(brew.stdout.trim(), "bin/gvproxy") : "/opt/homebrew/bin/gvproxy";
  }
  if (!existsSync(file))
    throw new Error(`gvproxy was not found at ${file}. Install it (apps/vmm/README.md) or pass --gvproxy.`);
  const dest = join(out, "bin/gvproxy");
  copyFileSync(file, dest);
  chmodSync(dest, 0o755);
  adhocSign(dest);
  log("gvproxy");
}

// ------------------------------------------------------------------------------------------------- main

export async function stageMacServer(opts) {
  const { target, out, cache } = opts;
  if (!TARGETS.includes(target)) throw new Error(`--target must be one of ${TARGETS.join(", ")}`);
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw new Error(`staging ${target} needs to run on that OS (this is ${process.platform}).`);
  mkdirSync(out, { recursive: true });
  mkdirSync(cache, { recursive: true });
  for (const name of ["node", "server", "ui", "cli", "bin", "lib"])
    rmSync(join(out, name), { recursive: true, force: true });

  await stageNode(out, cache, target);
  if (!opts.skipDeploy) {
    deployApp(out, { hoisted: opts.hoisted });
    tidyServerTree(out);
    const notices = join(root, "dist/NOTICES.md");
    if (existsSync(notices)) copyFileSync(notices, join(out, "ui/dist/NOTICES.md"));
    else log("dist/NOTICES.md is missing, so About shows no notices (the release workflow generates it)");
  }
  writeLaunchers(out);
  await stageLlama(out, cache, target);
  await stageRestic(out, cache, target);
  adhocSign(await bundleGithubCli({ platform: target, outDir: out }));
  {
    const krunPrefix = opts.krunPrefix ?? capture("brew", ["--prefix", "libkrun"]).trim();
    stageVmm(out, { buildVmm: opts.buildVmm, krunLib: join(krunPrefix, "lib") });
    const names = bundleDylibs(out, krunPrefix, opts.krunfwLib);
    log(`lib/: ${names.join(", ")}`);
    stageGuest(out);
    stageGvproxy(out, opts.gvproxy);
  }
  copyFileSync(join(root, "LICENSE"), join(out, "LICENSE"));
  copyFileSync(join(root, "NOTICE"), join(out, "NOTICE"));
  verify(out, target);
  log(`staged ${target} into ${out}`);
}

/** Required files in every macOS server tarball. */
export function verify(out, target) {
  const need = [
    "node/bin/node",
    "server/dist/main.js",
    "ui/dist/index.html",
    "cli/dist/main.js",
    "bin/llama-server",
    "bin/restic",
    "bin/gh",
    "bin/gh.LICENSE",
    "bin/turnpanel",
    ...(target === "darwin-arm64"
      ? [
          "bin/turnpanel-vmm",
          "bin/gvproxy",
          "bin/tp-guest-linux-arm64",
          "lib/libkrun.1.dylib",
          "lib/libkrunfw.5.dylib",
        ]
      : []),
  ];
  const missing = need.filter((f) => !existsSync(join(out, f)));
  if (missing.length) throw new Error(`the staged tree is missing: ${missing.join(", ")}`);
  for (const f of need) if (statSync(join(out, f)).size === 0) throw new Error(`${f} is empty`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({
    options: {
      target: { type: "string" },
      out: { type: "string" },
      cache: { type: "string" },
      "krun-prefix": { type: "string" },
      "krunfw-lib": { type: "string" },
      gvproxy: { type: "string" },
      "build-vmm": { type: "boolean", default: false },
      hoisted: { type: "boolean", default: true },
      "skip-deploy": { type: "boolean", default: false },
    },
  });
  const host = `${process.platform}-${process.arch}`;
  try {
    await stageMacServer({
      target: values.target ?? host,
      out: resolve(values.out ?? join(root, "dist/macos-server")),
      cache: resolve(values.cache ?? join(root, "dist/cache/macos")),
      krunPrefix: values["krun-prefix"],
      krunfwLib: values["krunfw-lib"],
      gvproxy: values.gvproxy,
      buildVmm: values["build-vmm"],
      hoisted: values.hoisted,
      skipDeploy: values["skip-deploy"],
    });
  } catch (err) {
    console.error(`stage-macos: ${err.message}`);
    process.exit(1);
  }
}
