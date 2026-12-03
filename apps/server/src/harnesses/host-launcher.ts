import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, parse, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiError } from "@turnpanel/api";
import { linkSkillsOnDisk, type SkillsLink } from "./skills-link.js";
import type { HarnessProcess, ProcessLauncher } from "./types.js";

/**
 * Runs a command on a terminal from the host, for a login that prints nothing without one (Claude Code's
 * setup-token). Node has no pty of its own, so `expect` (in every macOS) owns one: it starts the command from
 * TP_PTY_ARGV at the given size, copies the terminal to stdout and types stdin into it as it arrives. Without
 * expect, Linux's util-linux `script` does the same. On Windows a PowerShell helper the server ships
 * (`windows-pty.ps1`) hosts the command under a pseudoconsole (ConPTY) the same way. `script` runs its command with
 * $SHELL, or else the account's login shell, which for a service account such as `turnpanel` is nologin ("This
 * account is currently not available"), so it is given /bin/sh.
 */
const WINDOWS_PTY_SCRIPT = fileURLToPath(new URL("./windows-pty.ps1", import.meta.url));

const expectScript = (size: { cols: number; rows: number }) => `log_user 1
set timeout -1
set stty_init "cols ${size.cols} rows ${size.rows}"
spawn -noecho {*}$env(TP_PTY_ARGV)
fconfigure stdin -blocking 0 -translation binary
fileevent stdin readable { set typed [read stdin]; if {$typed ne ""} { send -- $typed } elseif {[eof stdin]} { fileevent stdin readable {} } }
expect { -re {.+} { exp_continue } eof }
exit [lindex [wait] 3]`;

export function onTerminal(
  argv: string[],
  size: { cols: number; rows: number },
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
  ptyScript: string = WINDOWS_PTY_SCRIPT,
): { argv: string[]; env: Record<string, string> } {
  if (platform === "win32") {
    // The command goes as base64 JSON, so none of its words is read as one of PowerShell's own parameters.
    const command = Buffer.from(JSON.stringify({ argv }), "utf8").toString("base64");
    return {
      argv: [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        ptyScript,
        "-Cols",
        String(size.cols),
        "-Rows",
        String(size.rows),
        "-CommandBase64",
        command,
      ],
      env: {},
    };
  }
  const expect = ["/usr/bin/expect", "/bin/expect", "/usr/local/bin/expect"].find((p) => exists(p));
  if (expect) return { argv: [expect, "-c", expectScript(size)], env: { TP_PTY_ARGV: tclList(argv) } };
  if (platform === "linux" && exists("/usr/bin/script")) {
    const quoted = argv.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
    return {
      argv: [
        "/usr/bin/script",
        "-qfec",
        `stty cols ${size.cols} rows ${size.rows}; exec ${quoted}`,
        "/dev/null",
      ],
      env: { SHELL: "/bin/sh" },
    };
  }
  throw new ApiError(
    "unavailable",
    "This sign-in needs a terminal, and this computer has neither expect nor script to give it one.",
  );
}

/** A Tcl list of the arguments, each braced, for expect's spawn. */
function tclList(argv: string[]): string {
  return argv.map((a) => (/[{}\\]/.test(a) ? `"${a.replace(/[\\"$[\]]/g, "\\$&")}"` : `{${a}}`)).join(" ");
}

/**
 * What a command means on Windows, where Node can't start a `.cmd` file or a script with a `#!` line directly.
 * `npm` and `npx` run as the server's own Node runtime running npm's entry script (the desktop app ships npm beside
 * node.exe). A program installed with npm is a `.cmd` shim beside a shell script; the shim names what it runs (a
 * script, which then runs on the same Node, or a program such as Claude Code's claude.exe), so that runs directly.
 * Any other `.cmd` is given to cmd.exe as one command line (the caller passes it verbatim). A script with a `#!`
 * line (an automation an agent wrote, a v1 wrapper) runs on the interpreter it names: node is the server's own,
 * sh and bash are Git for Windows' bash when it is installed. Anything else is started as given.
 */
export function windowsCommand(
  cmd: string,
  args: string[],
  env: Record<string, string>,
  node: string = process.execPath,
  exists: (path: string) => boolean = existsSync,
  read: (path: string) => string = (p) => readFileSync(p, "utf8"),
): [string, string[]] {
  if (cmd === "npm" || cmd === "npx") {
    const cli = win32.join(win32.dirname(node), "node_modules", "npm", "bin", `${cmd}-cli.js`);
    if (exists(cli)) return [node, [cli, ...args]];
    return [cmd, args];
  }
  if (!/[\\/]/.test(cmd)) return [cmd, args];
  const shim = `${cmd}.cmd`;
  if (exists(shim)) {
    // npm's shim ends in `"%dp0%\..\<package>\<bin>" %*` (older ones `"%~dp0\..."`), with `node` in front for a script.
    const target = /"%~?dp0%?\\([^"]+)"\s+%\*/.exec(read(shim))?.[1];
    if (target) {
      const path = win32.join(win32.dirname(cmd), target);
      return /\.[cm]?js$/i.test(path) ? [node, [path, ...args]] : [path, args];
    }
    const quote = (a: string) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);
    return ["cmd.exe", ["/d", "/s", "/c", `"${[quote(shim), ...args.map(quote)].join(" ")}"`]];
  }
  if (win32.parse(cmd).ext !== "" || !exists(cmd)) return [cmd, args];
  const shebang = /^#!\s*(\S+)(?:[ \t]+(\S+))?/.exec(read(cmd).slice(0, 200));
  if (!shebang?.[1]) return [cmd, args];
  const interpreter = win32.basename(shebang[1]) === "env" ? (shebang[2] ?? "") : win32.basename(shebang[1]);
  if (/^node(js)?$/.test(interpreter)) return [node, [cmd, ...args]];
  if (/^(sh|bash|dash|zsh)$/.test(interpreter)) {
    const bash = gitBash(env, exists);
    return bash ? [bash, [cmd, ...args]] : [cmd, args];
  }
  if (/^python3?$/.test(interpreter)) return ["python", [cmd, ...args]];
  return [cmd, args];
}

/** Git for Windows' bash, where its installer puts it, or undefined without one. */
function gitBash(env: Record<string, string>, exists: (path: string) => boolean): string | undefined {
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]]
    .filter((r): r is string => !!r)
    .map((r) => win32.join(r, "Git"));
  if (env.LOCALAPPDATA) roots.push(win32.join(env.LOCALAPPDATA, "Programs", "Git"));
  return roots.map((r) => win32.join(r, "bin", "bash.exe")).find((p) => exists(p));
}

/**
 * Runs harness processes directly on the host, as the service account: the
 * Super Space (architecture.md §1) and tests. `user` is ignored because there
 * is only one account here; the Super Space is admin-only for that reason.
 */
export class HostLauncher implements ProcessLauncher {
  private readonly jobFiles = new Map<string, string[]>();
  /** Live processes per job: a job's files go only when its last process ends. */
  private readonly liveByJob = new Map<string, number>();

  /**
   * `baseEnv` is the environment harnesses inherit (PATH and HOME), passed in by the composition root. Harness
   * sign-ins don't live in the account's keychain or home: TurnPanel hands each process its owner's own
   * (harnesses.md §6), so a person's home here is only theirs.
   */
  constructor(
    private readonly baseEnv: Record<string, string> = {},
    private readonly opts: {
      /**
       * Where the processes started here are listed, so the next run can stop any this run left behind (TurnPanel
       * stopped without ending them, or one hung past every signal). Without it nothing is listed.
       */
      registry?: string;
    } = {},
  ) {
    if (opts.registry) this.reapLeftovers(opts.registry);
  }

  private readonly running = new Map<number, string>();
  /** The listed processes that lead a process group of their own (services), which is stopped whole. */
  private readonly groups = new Set<number>();

  private saveRegistry(): void {
    if (!this.opts.registry) return;
    try {
      mkdirSync(dirname(this.opts.registry), { recursive: true });
      writeFileSync(
        this.opts.registry,
        JSON.stringify(
          [...this.running].map(([pid, command]) => ({
            pid,
            command,
            ...(this.groups.has(pid) ? { group: true } : {}),
          })),
        ),
      );
    } catch {
      // A list that can't be written only means the next run has less to clean up.
    }
  }

  /**
   * Stops the processes an earlier run started and left running. A process is stopped only while its command
   * line still names the program that was started, so a process ID the system has since reused is never touched.
   */
  private reapLeftovers(registry: string): void {
    let listed: { pid: number; command: string; group?: boolean }[] = [];
    try {
      listed = JSON.parse(readFileSync(registry, "utf8")) as typeof listed;
    } catch {
      return;
    }
    for (const { pid, command, group } of listed) {
      if (!Number.isInteger(pid) || pid <= 1 || !command) continue;
      try {
        // Windows names only the program (tasklist's first column), so the program's name is what is compared.
        const now =
          process.platform === "win32"
            ? execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
                encoding: "utf8",
                windowsHide: true,
              }).toLowerCase()
            : execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).trim();
        const expected = process.platform === "win32" ? basename(command).toLowerCase() : command;
        if (now.includes(expected)) {
          if (group && process.platform !== "win32") {
            try {
              process.kill(-pid, "SIGKILL");
            } catch {
              process.kill(pid, "SIGKILL");
            }
          } else process.kill(pid, "SIGKILL");
        }
      } catch {
        // Gone already.
      }
    }
    try {
      writeFileSync(registry, "[]");
    } catch {
      // As above.
    }
  }

  async start(opts: {
    user: string;
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    label: string;
    jobId?: string;
    pty?: { cols: number; rows: number };
    killGroupOnExit?: boolean;
  }): Promise<HarnessProcess> {
    const [given, ...givenArgs] = opts.argv;
    // A process group of its own, so its stop signal and the cleanup after it reach the whole tree (services.md).
    const group = opts.killGroupOnExit === true && process.platform !== "win32";
    if (!given) throw new Error("No command to start");
    const env: Record<string, string> = { ...this.baseEnv, ...opts.env };
    // Windows calls the home USERPROFILE: a process given a HOME of its own (a person's, a login's) keeps its
    // config and sign-in there, not in the account's own profile.
    if (process.platform === "win32" && opts.env.HOME && !opts.env.USERPROFILE)
      env.USERPROFILE = opts.env.HOME;
    // On Windows the program is found first (an npm shim, a script's interpreter), so a terminal wraps what really runs.
    let [cmd, args] =
      process.platform === "win32" ? windowsCommand(given, givenArgs, env) : [given, givenArgs];
    if (opts.pty) {
      const terminal = onTerminal([cmd, ...args], opts.pty);
      [cmd, ...args] = terminal.argv as [string, ...string[]];
      Object.assign(env, { TERM: "xterm-256color" }, terminal.env);
    }
    // The catalogue's installs run in "/", which on Windows is the drive's root: there already, and mkdir refuses it.
    const cwd = resolve(opts.cwd);
    if (parse(cwd).root !== cwd) await mkdir(cwd, { recursive: true });
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // No console window of its own for a program started on Windows; the server has none to share.
      windowsHide: true,
      ...(group ? { detached: true } : {}),
      // A command line already quoted for cmd.exe must reach it as it is.
      ...(cmd === "cmd.exe" ? { windowsVerbatimArguments: true } : {}),
    });
    if (opts.jobId) this.liveByJob.set(opts.jobId, (this.liveByJob.get(opts.jobId) ?? 0) + 1);
    const pid = child.pid;
    if (pid !== undefined && this.opts.registry) {
      this.running.set(pid, cmd);
      if (group) this.groups.add(pid);
      this.saveRegistry();
    }
    const signalGroup = (sig: NodeJS.Signals): boolean => {
      if (!group || pid === undefined) return false;
      try {
        process.kill(-pid, sig);
        return true;
      } catch {
        return false;
      }
    };
    // What the leader left behind goes with it, and stops holding its output open.
    if (group) child.once("exit", () => signalGroup("SIGKILL"));
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.once("error", () => resolve({ code: 127, signal: null }));
      child.once("close", (code, signal) => {
        resolve({ code, signal });
        if (pid !== undefined) this.groups.delete(pid);
        if (pid !== undefined && this.running.delete(pid)) this.saveRegistry();
        if (opts.jobId) {
          const left = (this.liveByJob.get(opts.jobId) ?? 1) - 1;
          if (left > 0) this.liveByJob.set(opts.jobId, left);
          else {
            this.liveByJob.delete(opts.jobId);
            void this.removeJobFiles(opts.jobId);
          }
        }
      });
    });
    return {
      write: (data) =>
        new Promise<void>((resolve, reject) => {
          if (!child.stdin.writable) return reject(new Error(`${opts.label} isn't accepting input any more`));
          child.stdin.write(data, (err) => (err ? reject(err) : resolve()));
        }),
      closeStdin: async () => {
        child.stdin.end();
      },
      stdout: child.stdout as AsyncIterable<Uint8Array>,
      stderr: child.stderr as AsyncIterable<Uint8Array>,
      signal: async (sig) => {
        if (!signalGroup(sig)) child.kill(sig);
      },
      exited,
      ...(pid !== undefined ? { pid } : {}),
    };
  }

  async writeFile(opts: {
    user: string;
    path: string;
    bytes: Uint8Array;
    mode: number;
    removeWithJob?: string;
  }): Promise<void> {
    await mkdir(dirname(opts.path), { recursive: true });
    await writeFile(opts.path, opts.bytes, { mode: opts.mode });
    await chmod(opts.path, opts.mode);
    if (opts.removeWithJob) {
      const list = this.jobFiles.get(opts.removeWithJob) ?? [];
      list.push(opts.path);
      this.jobFiles.set(opts.removeWithJob, list);
    }
  }

  async readFile(opts: { user: string; path: string }): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(opts.path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  }

  async removeFile(opts: { user: string; path: string }): Promise<void> {
    await rm(opts.path, { force: true });
  }

  linkSkills(opts: SkillsLink): Promise<string[]> {
    return linkSkillsOnDisk(opts);
  }

  private async removeJobFiles(jobId: string): Promise<void> {
    for (const path of this.jobFiles.get(jobId) ?? []) await rm(path, { force: true });
    this.jobFiles.delete(jobId);
  }
}
