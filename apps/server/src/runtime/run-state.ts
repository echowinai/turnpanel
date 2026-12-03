import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * What the runtime writes under `<data>/spaces/<id>/run/` so a restarted server can find the VM
 * processes that kept running (space-runtime.md section 2). The boot token is in it because the
 * guest agent redials with the token it was started with, and a new server has to accept it.
 * The file is private to the service account (mode 0600).
 */
export interface RunState {
  version: 1;
  vmmPid: number;
  gvproxyPid: number;
  guestSocket: string;
  netSocket: string;
  apiSocket: string;
  token: string;
  imageVersion: string;
  startedAt: string;
}

export const RUN_STATE_FILE = "state.json";

export function writeRunState(runDir: string, state: RunState): void {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const file = join(runDir, RUN_STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readRunState(runDir: string): RunState | null {
  let raw: string;
  try {
    raw = readFileSync(join(runDir, RUN_STATE_FILE), "utf8");
  } catch {
    return null;
  }
  try {
    const s = JSON.parse(raw) as Partial<RunState>;
    if (
      s.version !== 1 ||
      !Number.isInteger(s.vmmPid) ||
      !Number.isInteger(s.gvproxyPid) ||
      typeof s.guestSocket !== "string" ||
      typeof s.netSocket !== "string" ||
      typeof s.apiSocket !== "string" ||
      typeof s.token !== "string" ||
      typeof s.imageVersion !== "string" ||
      typeof s.startedAt !== "string"
    ) {
      return null;
    }
    return s as RunState;
  } catch {
    return null;
  }
}

export function clearRunState(runDir: string): void {
  rmSync(join(runDir, RUN_STATE_FILE), { force: true });
}

/** Questions about processes, so the reattach decision can be tested without real ones. */
export interface ProcessProbe {
  isAlive(pid: number): boolean;
  /** The program a pid is running (its command line), or null if it is gone. */
  commandLine(pid: number): string | null;
  /** Also finds processes started just before a crash could write their PIDs. */
  list?(): { pid: number; command: string }[];
  kill(pid: number, signal: NodeJS.Signals): void;
}

function linuxCommandLine(pid: number): string | null {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return args.replace(/\0$/, "").replaceAll("\0", " ") || null;
  } catch {
    // The process has ended, or belongs to a user whose arguments we cannot read.
    return null;
  }
}

export const systemProbe: ProcessProbe = {
  isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      // ESRCH: gone. EPERM: it exists but belongs to someone else, so it is not ours either.
      return false;
    }
  },
  commandLine(pid) {
    if (process.platform === "linux") return linuxCommandLine(pid);
    try {
      if (process.platform === "win32") {
        // ps has no equivalent on Windows; the process table is asked through PowerShell (pid is a number).
        const out = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Math.trunc(pid)}').CommandLine`,
          ],
          { encoding: "utf8", windowsHide: true, timeout: 10_000 },
        ).trim();
        return out || null;
      }
      return (
        execFileSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 5_000,
        }).trim() || null
      );
    } catch {
      return null;
    }
  },
  list() {
    if (process.platform === "win32") return [];
    if (process.platform === "linux") {
      return readdirSync("/proc").flatMap((entry) => {
        if (!/^\d+$/.test(entry)) return [];
        const pid = Number(entry);
        const command = linuxCommandLine(pid);
        return command ? [{ pid, command }] : [];
      });
    }
    return execFileSync("ps", ["-axww", "-o", "pid=", "-o", "command="], {
      encoding: "utf8",
      timeout: 5_000,
    })
      .split("\n")
      .flatMap((line) => {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        return match?.[1] && match[2] ? [{ pid: Number(match[1]), command: match[2] }] : [];
      });
  },
  kill(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  },
};

/** True when `pid` is alive and still the program we started (a recycled pid is not). */
export function isOurs(probe: ProcessProbe, pid: number, program: string): boolean {
  if (pid <= 0 || !probe.isAlive(pid)) return false;
  const cmd = probe.commandLine(pid);
  return cmd?.includes(program) === true;
}

export type ReattachDecision =
  /** Nothing was running. */
  | { kind: "none" }
  /** Both processes are still ours: keep them and wait for the guest agent to redial. */
  | { kind: "adopt"; state: RunState }
  /** Only part of the pair survived. The network or the VM cannot be rebuilt around it, so end it and start again. */
  | { kind: "cleanup"; pids: number[] };

/**
 * Decides what to do with the VM processes a previous server left behind. A VM whose gvproxy died has
 * lost its network and cannot get a new one without a restart, and a gvproxy without its VM is
 * only a leak, so both of those are cleaned up rather than adopted.
 */
export function decideReattach(
  state: RunState | null,
  probe: ProcessProbe,
  names: { vmm: string; gvproxy: string },
): ReattachDecision {
  if (!state) return { kind: "none" };
  const vmm = isOurs(probe, state.vmmPid, names.vmm);
  const gv = isOurs(probe, state.gvproxyPid, names.gvproxy);
  if (vmm && gv) return { kind: "adopt", state };
  const pids = [vmm ? state.vmmPid : 0, gv ? state.gvproxyPid : 0].filter((p) => p > 0);
  return pids.length > 0 ? { kind: "cleanup", pids } : { kind: "none" };
}
