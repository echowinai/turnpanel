#!/usr/bin/env node
// `pnpm dev`: sets up whatever is missing, then runs TurnPanel in
// development mode.
//
// Setup, each step only when needed:
//   1. dependencies (pnpm install when the lockfile or a package.json is newer than the install);
//   2. a full TypeScript build of every package and app, and the App SDK's generated tool types;
//   3. for regular spaces (macOS on Apple silicon, Linux with /dev/kvm): the guest agent, turnpanel-vmm
//      and the base image. Missing system tools (Go, Rust, libkrun, gvproxy) are reported with the
//      command to install them, never installed behind your back; the Super Space works without them;
//   4. the TurnPanel add-on, when its project is beside this one (../turnpanel-private/addon, ../turnpanel-addon,
//      or the folder in TURNPANEL_ADDON_REPO): cargo build, then addon_path points at the result so development has the real
//      account, hosted models, web search, tunnel and telemetry features (addon.md section 2). Without the
//      repository, or when cargo fails, dev runs with no add-on.
// Then: TypeScript in watch mode over every package, the server restarting whenever a package or the
// server is rebuilt, and the UI on Vite with hot reload. The UI is also rebuilt into apps/ui/dist on every change,
// because the server serves that copy to everything that doesn't come through Vite (the tunnel, the server's own
// port), so those see the same UI as the hot-reload one.
//
// Data and the node secret key live in .dev/, so a development server never touches ~/.turnpanel or
// the OS keychain. Flags: --no-vm skips the VM setup; --reset deletes .dev/ first.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { arch, networkInterfaces, platform } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { addonBinaryPath, findAddonRepo } from "./addon-dev.mjs";
import { buildDevImage, devImageInputs } from "./dev-base-image.mjs";
import { devContainerNode } from "./dev-lima.mjs";

const root = new URL("..", import.meta.url).pathname;
const args = new Set(process.argv.slice(2));
const dev = join(root, ".dev");
const say = (line) => console.log(`\x1b[36m[dev]\x1b[0m ${line}`);
const warn = (line) => console.log(`\x1b[33m[dev]\x1b[0m ${line}`);

function has(cmd) {
  return spawnSync(platform() === "win32" ? "where" : "which", [cmd], { stdio: "ignore" }).status === 0;
}

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: "inherit", ...opts });
  if (r.status !== 0) {
    if (opts.optional) return false;
    console.error(`\n${cmd} ${cmdArgs.join(" ")} failed.`);
    process.exit(r.status ?? 1);
  }
  return true;
}

/** Newest modification time under a path, skipping build output and dependencies. */
function newest(path) {
  if (!existsSync(path)) return 0;
  const st = statSync(path);
  if (!st.isDirectory()) return st.mtimeMs;
  let latest = 0;
  for (const name of readdirSync(path)) {
    if (["node_modules", "dist", "target", "out", ".git"].includes(name)) continue;
    latest = Math.max(latest, newest(join(path, name)));
  }
  return latest;
}

const stale = (output, ...inputs) =>
  !existsSync(output) || Math.max(...inputs.map(newest)) > statSync(output).mtimeMs;

// 0. Node and pnpm
// 24.22.1 is the security release with the Brotli decoder fix (CVE-2026-111497) the server's web fetch relies on.
const [major, minor, patch] = process.versions.node.split(".").map(Number);
if (major < 24 || (major === 24 && (minor < 22 || (minor === 22 && patch < 1)))) {
  console.error(`TurnPanel needs Node 24.22.1 or later; this is ${process.versions.node}.`);
  process.exit(1);
}
const pnpm = has("pnpm") ? ["pnpm"] : ["corepack", "pnpm"];
const pn = (pnArgs, opts) => run(pnpm[0], [...pnpm.slice(1), ...pnArgs], opts);

if (args.has("--reset")) {
  // Space VMs outlive the server by design; stop the dev workspace's own before deleting their disks.
  if (platform() !== "win32") spawnSync("pkill", ["-f", dev], { stdio: "ignore" });
  say("Removing .dev/ for a fresh workspace.");
  rmSync(dev, { recursive: true, force: true });
}

// 1. Dependencies
const installed = join(root, "node_modules", ".modules.yaml");
const manifests = ["pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml"].map((f) => join(root, f));
for (const dir of ["apps", "packages"]) {
  for (const name of readdirSync(join(root, dir))) manifests.push(join(root, dir, name, "package.json"));
}
if (stale(installed, ...manifests.filter(existsSync))) {
  say("Installing dependencies.");
  pn(["install"]);
}

// 2. Build every package once, so the server has something to start from
say("Building packages and apps.");
pn(["exec", "tsc", "-b"]);
// The SDK's tool types come from packages/api's build, so this runs after it; the watch below rebuilds the SDK
// when they changed.
pn(["--filter", "@turnpanel/app-sdk", "generate"], { optional: true });
run("node", ["apps/server/scripts/copy-assets.mjs"]);

// 3. Regular spaces
const env = {
  ...process.env,
  TURNPANEL_DATA_DIR: join(dev, "data"),
  TURNPANEL_SECRET_KEY_FILE: join(dev, "secret.key"),
  // TurnPanel Server unless `pnpm dev:personal` says otherwise. Set here rather than left to the default, because a
  // variant saved in the dev workspace's settings would otherwise win; set, it stays switchable in Settings > Developer.
  TURNPANEL_VARIANT: process.env.TURNPANEL_VARIANT ?? "server",
  // All interfaces, so phones and other machines on the local network can reach it too.
  TURNPANEL_LISTEN: process.env.TURNPANEL_LISTEN ?? "0.0.0.0:7337",
  // The UI's Vite server proxies from this machine and says which browser it is serving (X-Forwarded-For), so a
  // phone on the network counts as on the network, not as this computer.
  TURNPANEL_TRUSTED_PROXIES: process.env.TURNPANEL_TRUSTED_PROXIES ?? "127.0.0.1,::1",
};

function setUpVms() {
  const mac = platform() === "darwin";
  if (mac && arch() !== "arm64") return "Intel Macs can't run space VMs";
  if (platform() === "linux" && !existsSync("/dev/kvm")) return "this machine has no /dev/kvm";
  if (!mac && platform() !== "linux") return `${platform()} can't run space VMs yet`;

  const missing = [];
  if (!has("go")) missing.push(mac ? "brew install go" : "install Go 1.27 or later");
  const cargo = has("cargo") ? "cargo" : mac && has("brew") ? findRustup() : undefined;
  if (!cargo) missing.push(mac ? "brew install rustup && rustup default stable" : "install Rust (rustup)");
  if (mac && !brewHas("libkrun")) missing.push("packaging/scripts/install-krun-macos.sh");
  else if (mac) {
    const lost = krunMissingLibraries();
    if (lost.length)
      missing.push(`packaging/scripts/install-krun-macos.sh  (libkrun can't load ${lost.join(", ")})`);
  }
  if (!has("gvproxy") && !existsSync("/opt/homebrew/bin/gvproxy"))
    missing.push(mac ? "brew install slp/krun/gvproxy" : "install gvproxy (gvisor-tap-vsock)");
  if (missing.length) return `missing tools; run:\n    ${missing.join("\n    ")}`;

  // Keep unrelated commits and dirty flags out of the guest binary in both dev build paths.
  const guestEnv = { ...process.env, GOFLAGS: `${process.env.GOFLAGS ?? ""} -buildvcs=false`.trim() };
  const guest = join(root, "apps/guest-agent");
  if (stale(join(guest, "dist", `tp-guest-linux-${arch() === "arm64" ? "arm64" : "amd64"}`), guest)) {
    say("Building the guest agent.");
    if (!run("make", ["-C", guest], { optional: true, env: guestEnv })) return "the guest agent didn't build";
  }

  const vmm = join(root, "apps/vmm");
  if (stale(join(vmm, "dist", "turnpanel-vmm"), join(vmm, "src"), join(vmm, "Cargo.toml"))) {
    say("Building turnpanel-vmm.");
    const path = cargo.includes("/") ? `${join(cargo, "..")}:${process.env.PATH}` : process.env.PATH;
    if (!run("bash", [join(vmm, "build.sh")], { optional: true, env: { ...process.env, PATH: path } }))
      return "turnpanel-vmm didn't build";
  }

  const image = baseImagePath();
  // Rebuilt only when what goes into it changed, by content: an edit, a pull or a branch switch that leaves the
  // bundled CLI, the guest agent and the recipe byte-for-byte the same keeps the image.
  const stamp = image.replace(/\.img$/, ".inputs");
  const inputs = baseImageInputs();
  const built = existsSync(stamp) ? readFileSync(stamp, "utf8").trim() : undefined;
  // An image built before the stamp existed is kept when it is newer than its inputs.
  const fresh =
    existsSync(image) && (built === undefined ? !staleByTime(image) : built === inputs?.fingerprint);
  if (fresh) {
    if (built === undefined && inputs) writeFileSync(stamp, `${inputs.fingerprint}\n`);
  } else {
    const ok = buildDevImage({
      image,
      arch: arch() === "arm64" ? "aarch64" : "x86_64",
      recipe: inputs?.recipe,
      warn,
      build: (...flags) => {
        say(
          flags.length
            ? "Refreshing TurnPanel files in the base image."
            : "Building the full base image. This can take several minutes.",
        );
        return run("bash", [join(root, "images/base/build.sh"), ...flags], { optional: true, env: guestEnv });
      },
    });
    if (!ok) {
      // An older image still boots spaces; without one the server would say there is no base image at all.
      const older = newestBuiltImage();
      if (!older) return "the base image didn't build";
      warn(`The base image didn't build, so spaces use the last one built (${older}).`);
      env.TURNPANEL_BASE_IMAGE = join(root, "images/base/out", older);
      return undefined;
    }
    // build.sh rebuilt the CLI and the guest agent itself, so take the fingerprint again.
    const after = baseImageInputs();
    if (after) writeFileSync(stamp, `${after.fingerprint}\n`);
    else rmSync(stamp, { force: true });
  }
  env.TURNPANEL_BASE_IMAGE = image;
  return undefined;
}

/**
 * A fingerprint of everything images/base/build.sh copies into the image: the guest agent binary, the bundled
 * turnpanel CLI (which carries the registry from packages/api), pi's TurnPanel extension without its tests, the
 * recipe and the GitHub CLI pins. Both builds are reproducible, so unchanged sources give the same bytes. Undefined
 * when the CLI doesn't bundle, which makes the caller build (and report the failure).
 */
function baseImageInputs() {
  // The guest agent binary is already current: setUpVms builds it before asking.
  const goarch = arch() === "arm64" ? "arm64" : "amd64";
  if (!pn(["-C", join(root, "apps/cli"), "--silent", "bundle"], { optional: true })) return undefined;
  return devImageInputs(root, goarch);
}

/** The check before the fingerprint existed: any of the image's sources modified after it was built. */
function staleByTime(image) {
  return stale(
    image,
    join(root, "apps/guest-agent"),
    join(root, "apps/cli/src"),
    join(root, "packages/api/src"),
    join(root, "packages/pi-extension/src"),
    join(root, "images/base/build.sh"),
    join(root, "images/base/recipe.env"),
    join(root, "images/base/packages.txt"),
    join(root, "images/base/guest"),
  );
}

/** The newest image images/base/build.sh left for this machine's architecture, by file name. */
function newestBuiltImage() {
  const out = join(root, "images/base/out");
  if (!existsSync(out)) return undefined;
  const suffix = `-${arch() === "arm64" ? "aarch64" : "x86_64"}.img`;
  return readdirSync(out)
    .filter((f) => f.endsWith(suffix))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
}

/** Homebrew libraries libkrun links that are no longer there (a `brew autoremove` can take libepoxy). */
function krunMissingLibraries() {
  const prefix = spawnSync("brew", ["--prefix", "libkrun"], { encoding: "utf8" }).stdout.trim();
  const linked = spawnSync("otool", ["-L", join(prefix, "lib", "libkrun.dylib")], { encoding: "utf8" });
  if (linked.status !== 0) return [];
  return linked.stdout
    .split("\n")
    .slice(1) // otool's first line names the file itself
    .map((line) => line.trim().split(" ")[0])
    .filter((lib) => lib.startsWith("/opt/homebrew/") && !existsSync(lib))
    .map((lib) => lib.split("/").pop());
}

function findRustup() {
  const r = spawnSync("brew", ["--prefix", "rustup"], { encoding: "utf8" });
  const bin = r.status === 0 ? join(r.stdout.trim(), "bin", "cargo") : "";
  return bin && existsSync(bin) ? bin : undefined;
}

function brewHas(formula) {
  return (
    has("brew") &&
    spawnSync("brew", ["--prefix", formula], { stdio: "ignore" }).status === 0 &&
    existsSync(spawnSync("brew", ["--prefix", formula], { encoding: "utf8" }).stdout.trim())
  );
}

function baseImagePath() {
  const recipe = spawnSync(
    "bash",
    ["-c", `. "${join(root, "images/base/recipe.env")}" && echo "$IMAGE_VERSION"`],
    {
      encoding: "utf8",
    },
  );
  const version = recipe.stdout.trim();
  return join(root, "images/base/out", `${version}-${arch() === "arm64" ? "aarch64" : "x86_64"}.img`);
}

if (args.has("--no-vm")) {
  say("Skipping the local VM build (--no-vm).");
} else {
  const why = setUpVms();
  if (why) warn(`Regular spaces are off: ${why}. The Super Space and everything else still work.`);
  else say("Regular spaces are ready.");
}

// 4. The add-on, when its repository is here
function setUpAddon() {
  const repo = findAddonRepo({ root, env: process.env });
  if (!repo) return;
  const cargo = has("cargo") ? "cargo" : findRustup();
  if (!cargo)
    return warn(
      `Found the add-on's repository at ${repo}, but cargo isn't installed, so dev runs without the add-on.`,
    );
  say(`Building the add-on from ${repo}.`);
  const path = cargo.includes("/") ? `${join(cargo, "..")}:${process.env.PATH}` : process.env.PATH;
  const built = spawnSync(cargo, ["build"], {
    cwd: repo,
    stdio: "inherit",
    env: { ...process.env, PATH: path },
  });
  const binary = addonBinaryPath(repo, platform());
  if (built.status !== 0 || !existsSync(binary))
    return warn(
      "The add-on didn't build, so dev runs without it. The Account page, hosted models, web search and the tunnel will say they need the add-on.",
    );
  env.TURNPANEL_ADDON_PATH = binary;
  say(`Using the add-on at ${binary}.`);
}
setUpAddon();

// 5. The dev workspace
mkdirSync(join(dev, "data"), { recursive: true, mode: 0o700 });
if (!existsSync(env.TURNPANEL_SECRET_KEY_FILE)) {
  writeFileSync(env.TURNPANEL_SECRET_KEY_FILE, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
}
chmodSync(env.TURNPANEL_SECRET_KEY_FILE, 0o600);

// 6. Watch and run
const watched = [
  "apps/server/dist",
  ...readdirSync(join(root, "packages")).map((p) => `packages/${p}/dist`),
].filter((p) => existsSync(join(root, p)));
const port = env.TURNPANEL_LISTEN.slice(env.TURNPANEL_LISTEN.lastIndexOf(":") + 1);
const lanAddresses = Object.values(networkInterfaces())
  .flat()
  .filter((a) => a && a.family === "IPv4" && !a.internal)
  .map((a) => a.address);

const ui = spawn(pnpm[0], [...pnpm.slice(1), "--filter", "@turnpanel/ui", "dev"], {
  cwd: root,
  stdio: ["inherit", "pipe", "inherit"],
});
let uiPort;
// Setup links the server printed before Vite said its port.
const heldLinks = [];
ui.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  // Vite picks the next free port when 5173 is taken, so read the one it chose.
  const found = /localhost:(\d+)/.exec(stripVTControlCharacters(chunk.toString()));
  if (found && !uiPort) {
    uiPort = found[1];
    const lines = [`UI (hot reload):  http://localhost:${uiPort}`];
    for (const ip of lanAddresses) lines.push(`  on your network: http://${ip}:${uiPort}`);
    lines.push(`Server:           http://localhost:${port}`);
    for (const ip of lanAddresses) lines.push(`  on your network: http://${ip}:${port}`);
    lines.push("Data is in .dev/.");
    for (const path of heldLinks.splice(0)) lines.push(`Setup link:       http://localhost:${uiPort}${path}`);
    for (const line of lines) say(line);
  }
});

// Opt in with the name of a staged Lima instance. Keep the VM runtime for spaces still on this Mac.
const limaFile = join(dev, "lima-node");
const limaName = platform() === "darwin" && existsSync(limaFile) ? readFileSync(limaFile, "utf8").trim() : "";
if (limaName) {
  env.TURNPANEL_CONTAINER_NODE = devContainerNode(dev, limaName);
  env.TURNPANEL_CLUSTER_LISTEN = "127.0.0.1:7338";
}
const server = spawn("node", [...watched.map((p) => `--watch-path=${p}`), "apps/server/dist/main.js"], {
  cwd: root,
  env,
  stdio: ["inherit", "pipe", "inherit"],
});
// The server prints its setup link on its own address, but in development the pages come from Vite, so the
// link has to open there. Each restart without an owner prints a fresh link. A link on a public URL someone
// set is left as it is.
const serverLink = new RegExp(`http://127\\.0\\.0\\.1:${port}(/setup\\?token=\\S+)`);
let partial = "";
server.stdout.on("data", (chunk) => {
  const lines = (partial + chunk.toString()).split("\n");
  partial = lines.pop();
  for (const line of lines) {
    // A setup restore exits the server with 75 to be started again (backups.md section 7.4); node --watch only
    // restarts on a change, so touch what it watches.
    if (line.includes("[restart] Restarting to put the restored backup in place")) {
      setTimeout(() => {
        const now = new Date();
        utimesSync(join(root, "apps/server/dist/main.js"), now, now);
      }, 500);
    }
    const link = serverLink.exec(line);
    if (!link) process.stdout.write(`${line}\n`);
    else if (uiPort) process.stdout.write(`${line.replace(serverLink, `http://localhost:${uiPort}$1`)}\n`);
    else heldLinks.push(link[1]);
  }
});

// Old files are kept, so a page loaded during a rebuild still finds its assets (a full build cleans them out).
// Vite lists every chunk it writes; only the outcome of each rebuild is worth a line here.
const uiBuild = spawn(
  pnpm[0],
  [
    ...pnpm.slice(1),
    "--filter",
    "@turnpanel/ui",
    "exec",
    "vite",
    "build",
    "--watch",
    "--emptyOutDir",
    "false",
  ],
  {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let uiBuildOutput = "";
const reportUiBuild = (chunk) => {
  const lines = (uiBuildOutput + stripVTControlCharacters(chunk.toString())).split("\n");
  uiBuildOutput = lines.pop();
  for (const line of lines) {
    if (/built in/.test(line)) say(`UI rebuilt for the server's own port and the tunnel (${line.trim()}).`);
    else if (/error/i.test(line)) warn(`UI build: ${line.trim()}`);
  }
};
uiBuild.stdout.on("data", reportUiBuild);
uiBuild.stderr.on("data", reportUiBuild);

const children = [
  ...(limaName
    ? [
        spawn("bash", ["scripts/lima-containers.sh", "dev-link"], {
          cwd: root,
          env: { ...process.env, TURNPANEL_LIMA_NAME: limaName },
          stdio: "inherit",
        }),
      ]
    : []),
  spawn(pnpm[0], [...pnpm.slice(1), "exec", "tsc", "-b", "--watch", "--preserveWatchOutput"], {
    cwd: root,
    stdio: "inherit",
  }),
  server,
  ui,
  uiBuild,
];
if (!lanAddresses.length) warn("No local network address found; only this machine can reach the dev server.");

const stop = () => {
  for (const c of children) c.kill("SIGTERM");
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
for (const c of children) c.on("exit", (code) => code && warn(`A dev process exited with code ${code}.`));
