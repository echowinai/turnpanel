#!/usr/bin/env node
// `pnpm dev:personal`: TurnPanel Personal as the desktop app shows it, in development. Runs `pnpm dev` with
// TURNPANEL_VARIANT=personal (its flags pass through: --reset, --no-vm), waits for the server on 127.0.0.1:7337,
// then opens the Tauri shell (`tauri dev`) against it. The window shows the server's own copy of the UI, which
// `pnpm dev` rebuilds on every change: reload the window to see one.
//
// The shell runs under its own identifier (com.turnpanel.desktop.dev), so its remembered settings (shell.json) are
// kept apart from an installed TurnPanel's. It needs Rust: when cargo isn't on the PATH, Homebrew's rustup (which
// links only `rustup` itself) and ~/.cargo/bin are looked in.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const say = (line) => console.log(`\x1b[35m[desktop]\x1b[0m ${line}`);
const SERVER = "http://127.0.0.1:7337";

const has = (cmd, env = process.env) =>
  spawnSync(platform() === "win32" ? "where" : "which", [cmd], { stdio: "ignore", env }).status === 0;

/** A PATH with cargo on it, or null when Rust isn't installed anywhere we know of. */
function cargoPath() {
  if (has("cargo")) return process.env.PATH;
  const places = [join(homedir(), ".cargo", "bin")];
  const brew = spawnSync("brew", ["--prefix", "rustup"], { encoding: "utf8" });
  if (brew.status === 0) places.unshift(join(brew.stdout.trim(), "bin"));
  const found = places.find((dir) => existsSync(join(dir, platform() === "win32" ? "cargo.exe" : "cargo")));
  return found ? `${found}${delimiter}${process.env.PATH}` : null;
}

const PATH = cargoPath();
if (!PATH) {
  console.error(
    "The desktop shell needs Rust, and cargo isn't installed. Install it from https://rustup.rs (or `brew install rustup`), run `rustup default stable`, then try again.",
  );
  process.exit(1);
}

const pnpm = has("pnpm") ? ["pnpm"] : ["corepack", "pnpm"];
const children = [];
let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 500).unref();
};
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

const dev = spawn("node", [join(root, "scripts", "dev.mjs"), ...process.argv.slice(2)], {
  cwd: root,
  env: { ...process.env, TURNPANEL_VARIANT: "personal" },
  stdio: "inherit",
});
children.push(dev);
dev.on("exit", (code) => stop(code ?? 0));

/** Resolves once the server answers its public setup status, which needs no account. */
async function serverUp() {
  for (;;) {
    if (stopping) return false;
    try {
      const res = await fetch(`${SERVER}/api/v1/setup`);
      if (res.ok) return true;
    } catch {
      // Not listening yet: the first run builds everything first.
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

if (await serverUp()) {
  say(`The server is up at ${SERVER}; opening the desktop shell.`);
  const shell = spawn(
    pnpm[0],
    [
      ...pnpm.slice(1),
      "--filter",
      "@turnpanel/desktop",
      "exec",
      "tauri",
      "dev",
      "--config",
      JSON.stringify({ identifier: "com.turnpanel.desktop.dev", productName: "TurnPanel Dev" }),
    ],
    { cwd: root, env: { ...process.env, PATH }, stdio: "inherit" },
  );
  children.push(shell);
  // Closing the shell's last window quits it, which ends development too.
  shell.on("exit", (code) => stop(code ?? 0));
}
