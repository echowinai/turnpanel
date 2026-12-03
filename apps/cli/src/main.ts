#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { loadServerConfig } from "@turnpanel/config";
import { run } from "./cli.js";
import { runCommand } from "./credentials.js";
import { SocketAdmin } from "./host.js";

// A reader that stops early (`turnpanel status --json | head -c 100`) closes the pipe, and the next write fails with
// EPIPE, which crashed the command with a stack trace. Stop quietly instead, as other command-line tools do.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw e;
  });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** One line from the terminal; a secret is read with echo off, so it never shows on screen or in scrollback. */
function ask(question: string, opts: { secret?: boolean } = {}): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (opts.secret) {
    // readline echoes each key through _writeToOutput; after the question is shown, write nothing back.
    const out = rl as unknown as { _writeToOutput: (s: string) => void };
    const show = out._writeToOutput.bind(rl);
    let asked = false;
    out._writeToOutput = (s) => {
      if (!asked) return show(s);
      if (s.includes("\n") || s.includes("\r")) show("\n");
    };
    return new Promise((resolve) => {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer);
      });
      asked = true;
    });
  }
  return new Promise((resolve) =>
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    }),
  );
}

/**
 * The node's data folder, found the way the server finds it. On a Linux system install that is the service
 * account's /var/lib/turnpanel, so a person who runs a host command as themselves is told to use
 * `sudo -u turnpanel` (host.ts) instead of being told nothing is running under their own home.
 */
function hostDataDir(): string {
  const found = loadServerConfig().values.dataDir as string;
  if (process.platform === "linux" && !existsSync(found) && existsSync("/var/lib/turnpanel"))
    return "/var/lib/turnpanel";
  return found;
}

/** What `turnpanel service` runs (service.ts): this machine's service manager, as root. */
const service = {
  platform: process.platform,
  isRoot: process.getuid?.() === 0,
  run: (command: string, args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(command, args, { encoding: "utf8" }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? "") });
      });
    }),
  exists: existsSync,
  stdout: (text: string) => process.stdout.write(text),
  stderr: (text: string) => process.stderr.write(text),
  home: homedir(),
};

const code = await run(process.argv.slice(2), {
  fetch: (url, init) => fetch(url, init),
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  readStdin,
  interrupted: () =>
    new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
    }),
  isTTY: process.stdout.isTTY === true,
  ...(process.stdin.isTTY ? { ask } : {}),
  service,
  run: runCommand,
  platform: process.platform,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Where the data folder is comes from the same settings the server reads (TURNPANEL_DATA_DIR, the config file).
  admin: new SocketAdmin({ dataDir: hostDataDir }),
  // The server sits beside the CLI: <install>/cli/dist/main.js and <install>/server/dist/main.js, in the repository too.
  localServer: (args) =>
    new Promise<number>((resolve) => {
      const server = fileURLToPath(new URL("../../server/dist/main.js", import.meta.url));
      if (!existsSync(server)) {
        process.stderr.write(`TurnPanel's server isn't installed beside this command (${server}).\n`);
        resolve(1);
        return;
      }
      const child = spawn(process.execPath, [server, ...args], { stdio: "inherit" });
      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
    }),
});
process.exitCode = code;
