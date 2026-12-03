#!/usr/bin/env node
// Stages everything the desktop app carries into apps/desktop/src-tauri/resources/ before `tauri build`
// (apps/desktop/README.md, "Release build"; docs/specs/distribution.md section 1):
//
//   node packaging/scripts/stage-desktop.mjs [--target darwin-arm64|win32-x64|linux-x64|linux-arm64] [--out <dir>]
//        [--cache <dir>] [--krun-prefix <dir>] [--krunfw-lib <dir>] [--gvproxy <file>] [--build-vmm] [--hoisted]
//        [--skip-deploy]
//
// Run it on the OS it stages for, after `pnpm build` (and, for Apple silicon, after apps/guest-agent `make` and
// apps/vmm/build.sh; --build-vmm runs those two when their output is missing). Layout of <out>:
//
//   node/       the Node runtime (node/bin/node, or node/node.exe), checksum-checked against nodejs.org's SHASUMS256
//   server/ ui/ cli/   from packaging/scripts/deploy-app.mjs (production node_modules, flat so Tauri carries them)
//   bin/        turnpanel (CLI launcher), llama-server with its libraries, restic (backups, from
//               scripts/bundle-restic.mjs and packaging/restic.lock.json); macOS and Linux add turnpanel-vmm,
//               gvproxy and the guest agent; Linux also adds turnpanel-sandbox.
//   lib/        libkrun, libkrunfw and what they link (macOS and Linux), made relocatable. --krunfw-lib names the
//               folder of a libkrunfw built with TurnPanel's kernel patches (packaging/libkrunfw/README.md), which
//               releases ship; without it Homebrew's unpatched libkrunfw is used, which is only for development
//
// The add-on (scripts/bundle-addon.mjs) is written into <out>/addon by its own step and is left alone here.
// On macOS the Mach-O files this script touches are signed ad hoc, and turnpanel-vmm with its entitlements
// (apps/vmm/entitlements.plist). Windows signing happens in the release workflow, which needs Azure.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  node: { version: "24.22.2" }, // checksums come from nodejs.org's SHASUMS256.txt. 24.22.1 or later: CVE-2026-111497 (Brotli)
  llama: {
    tag: "b11765", // the same tag packaging/docker/Dockerfile builds from
    sourceSha256: "450d3b4cb6297049ef33fdf8ccb5a61cbbc0e0bd3acf9fe6d78f51efdeca9808",
    assets: {
      "darwin-arm64": {
        file: "llama-b11765-bin-macos-arm64.tar.gz",
        sha256: "411350ac7aa943907db7867b3b3a112166f60d7dc9748c7f7528f3e5f223a4f2",
      },
      "win32-x64": {
        file: "llama-b11765-bin-win-cpu-x64.zip",
        sha256: "51188c5e887e49507a4df0baf57b0ac842df3f97e7c92950209e3b0e13b04548",
      },
    },
  },
};

const TARGETS = ["darwin-arm64", "win32-x64", "linux-x64", "linux-arm64"];

function log(msg) {
  console.log(`stage-desktop: ${msg}`);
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

/** Unpacks a .zip or .tar.gz into `into` with tools every runner has. */
function extract(archive, into) {
  mkdirSync(into, { recursive: true });
  if (archive.endsWith(".zip")) {
    if (process.platform === "win32") {
      run("powershell", [
        "-NoProfile",
        "-Command",
        `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${into}' -Force`,
      ]);
    } else run("unzip", ["-q", "-o", archive, "-d", into]);
  } else run("tar", ["-xzf", archive, "-C", into]);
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
  const win = target.startsWith("win32");
  const stem = `node-v${v}-${win ? "win-x64" : target}`;
  const file = `${stem}.${win ? "zip" : "tar.gz"}`;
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
  // npm comes along: agents such as Claude Code and Codex install with it into spaces that run on this computer, and
  // a fresh Mac or Windows PC has none of its own. The server puts this folder on those spaces' PATH.
  if (win) {
    copyFileSync(join(tmp, stem, "node.exe"), join(dir, "node.exe"));
    cpSync(join(tmp, stem, "node_modules/npm"), join(dir, "node_modules/npm"), {
      recursive: true,
      dereference: true,
    });
    for (const cmd of ["npm.cmd", "npx.cmd"]) copyFileSync(join(tmp, stem, cmd), join(dir, cmd));
  } else {
    mkdirSync(join(dir, "bin"));
    copyFileSync(join(tmp, stem, "bin/node"), join(dir, "bin/node"));
    chmodSync(join(dir, "bin/node"), 0o755);
    cpSync(join(tmp, stem, "lib/node_modules/npm"), join(dir, "lib/node_modules/npm"), {
      recursive: true,
      dereference: true,
    });
    // The tarball's bin/npm and bin/npx are symlinks, which Tauri can't carry; these do the same.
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
  }
  copyFileSync(join(tmp, stem, "LICENSE"), join(dir, "LICENSE"));
  log(`node ${v} for ${target}`);
}

/** Removes what the target will never load, and what Tauri's resource bundler can't carry (symlinks). */
function tidyServerTree(out, target) {
  const [os, cpu] = target.split("-");
  const onnxBin = join(out, "server/node_modules/onnxruntime-node/bin/napi-v6");
  if (existsSync(onnxBin)) {
    for (const platform of readdirSync(onnxBin)) {
      const dir = join(onnxBin, platform);
      if (platform !== os) rmSync(dir, { recursive: true, force: true });
      else
        for (const arch of readdirSync(dir))
          if (arch !== cpu) rmSync(join(dir, arch), { recursive: true, force: true });
    }
  }
  for (const part of ["server", "cli"]) {
    // node_modules/.bin only holds symlinks to scripts that nothing here runs.
    const bins = [];
    walk(join(out, part), (p, st) => {
      if (st.isDirectory() && basename(p) === ".bin" && p.includes("node_modules")) bins.push(p);
    });
    for (const p of bins) rmSync(p, { recursive: true, force: true });
  }
}

/** Tauri's resource globbing skips symlinks to folders and fails on dangling ones; refuse to continue with any. */
function assertNoSymlinks(out) {
  const found = [];
  const check = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) found.push(`${p} -> ${readlinkSync(p)}`);
      else if (st.isDirectory()) check(p);
    }
  };
  check(out);
  if (found.length)
    throw new Error(
      `the staged tree has ${found.length} symlink(s), which Tauri would drop:\n  ${found.slice(0, 10).join("\n  ")}`,
    );
}

function writeLaunchers(out, win) {
  const bin = join(out, "bin");
  mkdirSync(bin, { recursive: true });
  if (win) {
    writeFileSync(
      join(bin, "turnpanel.cmd"),
      '@echo off\r\n"%~dp0..\\node\\node.exe" "%~dp0..\\cli\\dist\\main.js" %*\r\n',
    );
  } else {
    const file = join(bin, "turnpanel");
    // shellcheck-style note: $0 and $@ belong to the launcher being written, not to this script. It follows a link
    // to itself first (one on PATH), by hand, since macOS before 12.3 has no readlink -f.
    writeFileSync(
      file,
      '#!/bin/sh\np="$0"\nwhile [ -L "$p" ]; do l="$(readlink "$p")"; case "$l" in /*) p="$l" ;; *) p="$(dirname "$p")/$l" ;; esac; done\nhere="$(dirname "$p")"\nexec "$here/../node/bin/node" "$here/../cli/dist/main.js" "$@"\n',
    );
    chmodSync(file, 0o755);
  }
}

// Build Linux's CPU-only helper on the same baseline as the shell, so prebuilt binaries cannot raise its glibc floor.
async function stageLinuxLlama(out, cache) {
  const { tag, sourceSha256 } = PINS.llama;
  const archive = await download(
    `https://github.com/ggml-org/llama.cpp/archive/refs/tags/${tag}.tar.gz`,
    join(cache, `llama-${tag}-source.tar.gz`),
    sourceSha256,
  );
  const tmp = join(cache, `llama-${tag}-source`);
  freshDir(tmp);
  extract(archive, tmp);
  const source = join(tmp, `llama.cpp-${tag}`);
  const build = join(tmp, "build");
  run("cmake", [
    "-S",
    source,
    "-B",
    build,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DBUILD_SHARED_LIBS=OFF",
    "-DCMAKE_EXE_LINKER_FLAGS=-static-libstdc++ -static-libgcc",
    "-DGGML_NATIVE=OFF",
    "-DGGML_AVX=OFF",
    "-DGGML_AVX2=OFF",
    "-DGGML_BMI2=OFF",
    "-DGGML_FMA=OFF",
    "-DGGML_F16C=OFF",
    "-DGGML_OPENMP=OFF",
    "-DLLAMA_OPENSSL=OFF",
    "-DLLAMA_USE_PREBUILT_UI=OFF",
  ]);
  run("cmake", ["--build", build, "--target", "llama-server", "--parallel", "2"]);
  const server = join(out, "bin/llama-server");
  copyFileSync(join(build, "bin/llama-server"), server);
  chmodSync(server, 0o755);
  copyFileSync(join(source, "LICENSE"), join(out, "bin/llama-server.LICENSE"));
  rmSync(tmp, { recursive: true, force: true });
  log(`llama-server ${tag} (built from source)`);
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
  // macOS archives keep everything in one folder named after the release, older ones under build/bin; Windows ones are flat.
  const top = join(tmp, `llama-${PINS.llama.tag}`);
  const src = existsSync(top) ? top : existsSync(join(tmp, "build/bin")) ? join(tmp, "build/bin") : tmp;
  const win = target.startsWith("win32");
  const server = join(src, win ? "llama-server.exe" : "llama-server");
  if (!existsSync(server)) throw new Error(`${asset.file} has no llama-server`);
  const bin = join(out, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of readdirSync(src)) {
    const keep =
      name === (win ? "llama-server.exe" : "llama-server") ||
      (win ? name.endsWith(".dll") : name.endsWith(".dylib")) ||
      /^ggml-.*\.(metal|h)$/.test(name);
    if (keep) copyFileSync(join(src, name), join(bin, name));
  }
  if (existsSync(join(src, "LICENSE"))) copyFileSync(join(src, "LICENSE"), join(bin, "llama-server.LICENSE"));
  if (!win) chmodSync(join(bin, "llama-server"), 0o755);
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

function stageLinuxSandboxes(out, arch) {
  run("bash", [join(root, "packaging/scripts/stage-linux-sandboxes.sh"), out, arch]);
}

// ------------------------------------------------------------------------------------------------- main

export async function stageDesktop(opts) {
  const { target, out, cache } = opts;
  if (!TARGETS.includes(target)) throw new Error(`--target must be one of ${TARGETS.join(", ")}`);
  const [os, arch] = target.split("-");
  const win = os === "win32";
  const mac = os === "darwin";
  if (os !== process.platform || (os === "linux" && arch !== process.arch))
    throw new Error(`staging ${target} is unsupported on ${process.platform}-${process.arch}.`);
  mkdirSync(out, { recursive: true });
  mkdirSync(cache, { recursive: true });
  for (const name of ["node", "server", "ui", "cli", "bin", "lib"])
    rmSync(join(out, name), { recursive: true, force: true });

  await stageNode(out, cache, target);
  if (!opts.skipDeploy) {
    deployApp(out, { hoisted: opts.hoisted });
    tidyServerTree(out, target);
    const notices = join(root, "dist/NOTICES.md");
    if (existsSync(notices)) copyFileSync(notices, join(out, "ui/dist/NOTICES.md"));
    else log("dist/NOTICES.md is missing, so About shows no notices (the release workflow generates it)");
  }
  writeLaunchers(out, win);
  if (os === "linux") await stageLinuxLlama(out, cache);
  else await stageLlama(out, cache, target);
  await stageRestic(out, cache, target);
  const gh = await bundleGithubCli({ platform: target, outDir: out });
  if (mac) adhocSign(gh);
  if (mac) {
    const krunPrefix = opts.krunPrefix ?? capture("brew", ["--prefix", "libkrun"]).trim();
    stageVmm(out, { buildVmm: opts.buildVmm, krunLib: join(krunPrefix, "lib") });
    const names = bundleDylibs(out, krunPrefix, opts.krunfwLib);
    log(`lib/: ${names.join(", ")}`);
    stageGuest(out);
    stageGvproxy(out, opts.gvproxy);
  } else if (os === "linux") {
    stageLinuxSandboxes(out, arch);
    // Different builds can share a version. Their on-disk runtimes must never overwrite one another.
    writeFileSync(join(out, "appimage-build-id"), randomBytes(16).toString("hex") + "\n");
  }
  copyFileSync(join(root, "LICENSE"), join(out, "LICENSE"));
  copyFileSync(join(root, "NOTICE"), join(out, "NOTICE"));
  assertNoSymlinks(out);
  verify(out, target);
  log(`staged ${target} into ${out}`);
}

/** The files the shell and the server look for (apps/desktop/src-tauri/src/server.rs, packages/config/src/binaries.ts). */
export function verify(out, target) {
  const win = target.startsWith("win32");
  const linux = target.startsWith("linux-");
  const need = [
    win ? "node/node.exe" : "node/bin/node",
    "server/dist/main.js",
    "ui/dist/index.html",
    "cli/dist/main.js",
    win ? "bin/llama-server.exe" : "bin/llama-server",
    win ? "bin/restic.exe" : "bin/restic",
    win ? "bin/gh.exe" : "bin/gh",
    win ? "bin/gh.exe.LICENSE" : "bin/gh.LICENSE",
    win ? "bin/turnpanel.cmd" : "bin/turnpanel",
    ...(target === "darwin-arm64"
      ? [
          "bin/turnpanel-vmm",
          "bin/gvproxy",
          "bin/tp-guest-linux-arm64",
          "lib/libkrun.1.dylib",
          "lib/libkrunfw.5.dylib",
        ]
      : []),
    ...(linux
      ? [
          "appimage-build-id",
          "bin/turnpanel-vmm",
          "bin/gvproxy",
          "bin/turnpanel-sandbox",
          `bin/tp-guest-linux-${target === "linux-x64" ? "amd64" : "arm64"}`,
          "lib/libkrun.so.1",
          "lib/libkrunfw.so.5",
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
    await stageDesktop({
      target: values.target ?? host,
      out: resolve(values.out ?? join(root, "apps/desktop/src-tauri/resources")),
      cache: resolve(values.cache ?? join(root, "dist/cache/desktop")),
      krunPrefix: values["krun-prefix"],
      krunfwLib: values["krunfw-lib"],
      gvproxy: values.gvproxy,
      buildVmm: values["build-vmm"],
      hoisted: values.hoisted,
      skipDeploy: values["skip-deploy"],
    });
  } catch (err) {
    console.error(`stage-desktop: ${err.message}`);
    process.exit(1);
  }
}
