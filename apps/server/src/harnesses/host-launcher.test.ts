import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHostEnvironment } from "@turnpanel/config";
import { describe, expect, it } from "vitest";
import { HostLauncher, onTerminal, windowsCommand } from "./host-launcher.js";

describe("commands on Windows", () => {
  const node = "C:\\TurnPanel\\node\\node.exe";
  const shim = "C:\\data\\harnesses\\claude-code\\node_modules\\.bin\\claude";
  const codex = "C:\\data\\harnesses\\codex\\node_modules\\.bin\\codex";
  const files = new Map<string, string>([
    ["C:\\TurnPanel\\node\\node_modules\\npm\\bin\\npm-cli.js", ""],
    // npm's shim for a program (Claude Code ships claude.exe on Windows) and for a script (Codex's bin/codex.js).
    [
      `${shim}.cmd`,
      '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\..\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n',
    ],
    [
      `${codex}.cmd`,
      '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\@openai\\codex\\bin\\codex.js" %*\r\n)\r\n',
    ],
    ["C:\\tools\\other.cmd", "@echo other %*\r\n"],
    // Scripts with a #! line: an automation an agent wrote, and one for Node.
    ["C:\\data\\folder\\bin\\sync-notes", "#!/bin/sh\necho hi\n"],
    ["C:\\data\\folder\\bin\\report", "#!/usr/bin/env node\nconsole.log(1)\n"],
    ["C:\\Program Files\\Git\\bin\\bash.exe", ""],
  ]);
  const env = { ProgramFiles: "C:\\Program Files" };
  const exists = (p: string) => files.has(p);
  const read = (p: string) => files.get(p) ?? "";

  it("runs npm as the server's own Node running npm's entry script", () => {
    expect(
      windowsCommand("npm", ["install", "--prefix", "C:\\d i r", "x@1"], env, node, exists, read),
    ).toEqual([
      node,
      ["C:\\TurnPanel\\node\\node_modules\\npm\\bin\\npm-cli.js", "install", "--prefix", "C:\\d i r", "x@1"],
    ]);
  });

  it("runs what an npm-installed program's .cmd shim names: a program itself, a script on that Node", () => {
    expect(windowsCommand(shim, ["--version"], env, node, exists, read)).toEqual([
      "C:\\data\\harnesses\\claude-code\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
      ["--version"],
    ]);
    expect(windowsCommand(codex, ["--version"], env, node, exists, read)).toEqual([
      node,
      ["C:\\data\\harnesses\\codex\\node_modules\\@openai\\codex\\bin\\codex.js", "--version"],
    ]);
  });

  it("hands another .cmd to cmd.exe, quoted, and leaves everything else as it is", () => {
    expect(windowsCommand("C:\\tools\\other", ["a b", "c"], env, node, exists, read)).toEqual([
      "cmd.exe",
      ["/d", "/s", "/c", '"C:\\tools\\other.cmd "a b" c"'],
    ]);
    expect(windowsCommand("C:\\tools\\plain.exe", ["x"], env, node, exists, read)).toEqual([
      "C:\\tools\\plain.exe",
      ["x"],
    ]);
    expect(windowsCommand("sh", ["-c", "true"], env, node, exists, read)).toEqual(["sh", ["-c", "true"]]);
  });

  it("runs a script with a #! line on the interpreter it names: Git's bash for sh, the server's Node for node", () => {
    expect(windowsCommand("C:\\data\\folder\\bin\\sync-notes", ["x"], env, node, exists, read)).toEqual([
      "C:\\Program Files\\Git\\bin\\bash.exe",
      ["C:\\data\\folder\\bin\\sync-notes", "x"],
    ]);
    expect(windowsCommand("C:\\data\\folder\\bin\\report", [], env, node, exists, read)).toEqual([
      node,
      ["C:\\data\\folder\\bin\\report"],
    ]);
    // Without Git for Windows a shell script is started as it is, and fails as the program it isn't.
    expect(windowsCommand("C:\\data\\folder\\bin\\sync-notes", [], {}, node, exists, read)).toEqual([
      "C:\\data\\folder\\bin\\sync-notes",
      [],
    ]);
  });
});

describe.skipIf(process.platform !== "win32")("a process on a Windows host", () => {
  it("is given its HOME as USERPROFILE too, so Windows programs keep their config there", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-host-launcher-"));
    const launcher = new HostLauncher({ PATH: "C:\\Windows\\System32", SystemRoot: "C:\\Windows" });
    const home = join(root, "homes", "m-sam");
    const proc = await launcher.start({
      user: "m-sam",
      argv: ["cmd.exe", "/d", "/c", "echo %USERPROFILE%"],
      cwd: home,
      env: { HOME: home },
      label: "t",
    });
    let out = "";
    for await (const chunk of proc.stdout) out += Buffer.from(chunk).toString();
    await proc.exited;
    expect(out.trim()).toBe(home);
  });
});

describe("a process with a home of its own on the host", () => {
  it("adds nothing about the account's keychain or Claude Code's config folder to that home", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-host-launcher-"));
    const launcher = new HostLauncher({ HOME: join(root, "account"), PATH: "/usr/bin:/bin" });
    const home = join(root, "homes", "m-sam");
    const proc = await launcher.start({
      user: "m-sam",
      argv: ["sh", "-c", 'printf %s "$CLAUDE_CONFIG_DIR"'],
      cwd: home,
      env: { HOME: home },
      label: "t",
    });
    let out = "";
    for await (const chunk of proc.stdout) out += Buffer.from(chunk).toString();
    await proc.exited;
    expect(out).toBe("");
    expect(existsSync(join(home, "Library"))).toBe(false);
  });

  it("reads a file back, says when there is none, and removes it", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-host-launcher-"));
    const launcher = new HostLauncher({ PATH: "/usr/bin:/bin" });
    const path = join(root, "home", ".codex", "auth.json");
    expect(await launcher.readFile({ user: "m-sam", path })).toBeUndefined();
    await launcher.writeFile({ user: "m-sam", path, bytes: Buffer.from('{"a":1}'), mode: 0o600 });
    expect(Buffer.from((await launcher.readFile({ user: "m-sam", path })) ?? []).toString()).toBe('{"a":1}');
    await launcher.removeFile({ user: "m-sam", path });
    await launcher.removeFile({ user: "m-sam", path });
    expect(existsSync(path)).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("programs a run left behind", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("are stopped when the next run starts, and nothing else is", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-host-launcher-"));
    const registry = join(root, "run", "host-processes.json");
    const first = new HostLauncher({ PATH: "/usr/bin:/bin" }, { registry });
    const left = await first.start({
      user: "m-sam",
      argv: ["sleep", "30"],
      cwd: root,
      env: {},
      label: "left",
    });
    const pid = JSON.parse(readFileSync(registry, "utf8"))[0]?.pid as number;
    expect(alive(pid)).toBe(true);
    // A listed id now held by another program (here: this test) is never touched.
    writeFileSync(
      registry,
      JSON.stringify([
        { pid, command: "sleep" },
        { pid: process.pid, command: "sleep" },
      ]),
    );
    new HostLauncher({ PATH: "/usr/bin:/bin" }, { registry });
    await left.exited;
    expect(alive(pid)).toBe(false);
    expect(alive(process.pid)).toBe(true);
    expect(JSON.parse(readFileSync(registry, "utf8"))).toEqual([]);
  });
});

// Windows always has one: a pseudoconsole through the PowerShell helper the server ships.
const canTerminal =
  process.platform === "win32" ||
  ["/usr/bin/expect", "/bin/expect", "/usr/local/bin/expect", "/usr/bin/script"].some((p) => existsSync(p));

describe.skipIf(!canTerminal)("HostLauncher on a terminal", () => {
  it("gives a program that only talks to a terminal one, and types input into it", async () => {
    const root = mkdtempSync(join(tmpdir(), "tp-pty-"));
    // Like Claude Code's setup-token: silent without a terminal, then reads a line typed into it.
    const program = join(root, "needs-tty.mjs");
    writeFileSync(
      program,
      [
        "if (!process.stdout.isTTY) process.exit(3);",
        "console.log('cols ' + process.stdout.columns + ' https://sign-in.example.org/start');",
        "process.stdin.setRawMode(true);",
        "let typed = '';",
        "process.stdin.on('data', (d) => { typed += d; if (typed.includes('\\r')) { console.log('got ' + typed.trim()); process.exit(0); } });",
      ].join("\n"),
    );
    // Windows needs its system folders (powershell.exe, and SystemRoot for Node's random numbers).
    const launcher = new HostLauncher(
      process.platform === "win32" ? loadHostEnvironment() : { PATH: "/usr/bin:/bin" },
    );
    const proc = await launcher.start({
      user: "sam",
      argv: [process.execPath, program],
      cwd: root,
      env: {},
      label: "test",
      pty: { cols: 300, rows: 40 },
    });
    let out = "";
    const reading = (async () => {
      for await (const chunk of proc.stdout) out += Buffer.from(chunk).toString("utf8");
    })();
    for (let i = 0; i < 100 && !out.includes("https://"); i++) await new Promise((r) => setTimeout(r, 50));
    expect(out).toContain("cols 300 https://sign-in.example.org/start");
    await proc.write("abc-123\r");
    expect(await proc.exited).toMatchObject({ code: 0 });
    await reading;
    expect(out).toContain("got abc-123");
  }, 15_000);
});

describe("a terminal from util-linux script", () => {
  it("runs the command with /bin/sh, never the account's nologin shell", () => {
    const t = onTerminal(
      ["claude", "setup-token"],
      { cols: 200, rows: 50 },
      (p) => p === "/usr/bin/script",
      "linux",
    );
    expect(t.argv[0]).toBe("/usr/bin/script");
    expect(t.argv[2]).toBe("stty cols 200 rows 50; exec 'claude' 'setup-token'");
    expect(t.env).toEqual({ SHELL: "/bin/sh" });
  });

  it("is used only when expect isn't there", () => {
    const t = onTerminal(["claude"], { cols: 80, rows: 24 }, () => true, "linux");
    expect(t.argv[0]).toBe("/usr/bin/expect");
    expect(t.env).toEqual({ TP_PTY_ARGV: "{claude}" });
  });
});

describe.skipIf(process.platform === "win32")("a service's process tree on the host", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (what: () => boolean) => {
    for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
    return what();
  };

  it("is stopped whole by its stop signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-service-tree-"));
    const pidFile = join(dir, "child");
    const proc = await new HostLauncher(loadHostEnvironment()).start({
      user: "ignored",
      argv: ["/bin/sh", "-c", `sleep 60 & echo $! > ${pidFile}; wait`],
      cwd: dir,
      env: {},
      label: "service:test",
      killGroupOnExit: true,
    });
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(alive(child)).toBe(true);
    await proc.signal("SIGTERM");
    await proc.exited;
    expect(await until(() => !alive(child))).toBe(true);
  });

  it("leaves nothing behind once its leader exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tp-service-tree-"));
    const pidFile = join(dir, "child");
    const proc = await new HostLauncher(loadHostEnvironment()).start({
      user: "ignored",
      argv: ["/bin/sh", "-c", `sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}; exit 4`],
      cwd: dir,
      env: {},
      label: "service:test",
      killGroupOnExit: true,
    });
    expect((await proc.exited).code).toBe(4);
    const child = Number(readFileSync(pidFile, "utf8"));
    expect(await until(() => !alive(child))).toBe(true);
  });
});
