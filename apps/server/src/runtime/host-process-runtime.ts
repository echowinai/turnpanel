import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { join } from "node:path";
import { ApiError, type SpaceVmStatus } from "@turnpanel/api";
import { loadHostEnvironment } from "@turnpanel/config";
import { GuestAgentConnection } from "./guest-client.js";
import { directorySize, processUsage } from "./process-usage.js";
import type {
  GuestAgentClient,
  RestartReason,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeEventKind,
  SpaceRuntime,
  SpaceSpec,
  Unsubscribe,
  VmMetrics,
} from "./types.js";

export interface HostProcessRuntimeOptions {
  /** Spaces live in `<baseDir>/<spaceId>/{space,work,home}`. */
  baseDir: string;
  /** The built tp-guest binary (apps/guest-agent, `make host`). */
  guestBinary: string;
  /**
   * Environment for the agent, which its children inherit PATH and the like
   * from. Passed in because only packages/config reads the environment. Without it
   * a POSIX default PATH is used.
   */
  agentEnv?: Record<string, string>;
  /** Where Unix sockets go. Short paths matter (108 bytes at most), so the OS temp folder is the default. */
  socketDir?: string;
  /** Crashes inside `crashWindowMs` that stop the restarts (space-runtime.md section 3). */
  maxCrashes?: number;
  crashWindowMs?: number;
  /** Pause before restarting after a crash. */
  restartDelayMs?: number;
  /** How long a started agent may take to connect. */
  connectTimeoutMs?: number;
  /** Agent log lines (its stderr); the server routes them to the node log. */
  log?: (spaceId: string, line: string) => void;
  now?: () => number;
}

interface SpaceState {
  spec: SpaceSpec;
  status: SpaceVmStatus;
  client: GuestAgentConnection;
  root: string;
  spaceDir: string;
  child: ChildProcess | null;
  server: net.Server | null;
  token: string;
  crashes: number[];
  restartTimer: NodeJS.Timeout | null;
  /** Set while we are the ones ending the agent, so its exit is not a crash. */
  expectedExit: boolean;
  /** Fails a start in progress, for an agent that dies before it connects. */
  abortStart: ((err: ApiError) => void) | null;
  /** Serialises start/stop/restart for the space. */
  queue: Promise<unknown>;
}

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

/**
 * What the agent's environment holds besides the token and its paths. On Windows a process needs SystemRoot to
 * use sockets and the system folder, and the POSIX default PATH names nothing there, so the server's own PATH goes in.
 */
function baseAgentEnv(): Record<string, string> {
  if (os.platform() !== "win32") return { PATH: DEFAULT_PATH };
  const host = loadHostEnvironment();
  const env: Record<string, string> = {};
  for (const key of ["PATH", "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP"]) {
    const value = host[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Runs each space's guest agent as a normal process in host mode, with no VM:
 * the same agent protocol and the same SpaceRuntime interface, so most server
 * tests need no virtualisation (space-runtime.md section 1).
 */
export class HostProcessRuntime implements SpaceRuntime {
  private readonly spaces = new Map<string, SpaceState>();
  private readonly handlers = new Map<RuntimeEventKind, Set<(e: never) => void>>();
  private readonly opts: Required<
    Pick<HostProcessRuntimeOptions, "maxCrashes" | "crashWindowMs" | "restartDelayMs" | "connectTimeoutMs">
  > &
    HostProcessRuntimeOptions;
  private socketDir: string | null;

  constructor(options: HostProcessRuntimeOptions) {
    this.opts = {
      maxCrashes: 3,
      crashWindowMs: 10 * 60_000,
      restartDelayMs: 200,
      connectTimeoutMs: 10_000,
      ...options,
    };
    this.socketDir = options.socketDir ?? null;
  }

  capabilities(): RuntimeCapabilities {
    // This is not a VM runtime. It reports `vms: true` so the server will
    // create regular spaces on it; a node that says `vms: false` is only
    // allowed a Super Space (space-runtime.md section 6), and tests need both
    // kinds.
    return {
      vms: true,
      maxVcpus: os.availableParallelism(),
      memoryMiB: Math.floor(os.totalmem() / 2 ** 20),
      gpu: false,
    };
  }

  async ensure(spec: SpaceSpec): Promise<void> {
    const root = join(this.opts.baseDir, spec.spaceId);
    const spaceDir = spec.folder ?? join(root, "space");
    for (const d of [spaceDir, join(root, "work"), join(root, "home")]) mkdirSync(d, { recursive: true });
    const existing = this.spaces.get(spec.spaceId);
    if (existing) {
      existing.spec = spec;
      return;
    }
    this.spaces.set(spec.spaceId, {
      spec,
      status: "stopped",
      client: new GuestAgentConnection(),
      root,
      spaceDir,
      child: null,
      server: null,
      token: "",
      crashes: [],
      restartTimer: null,
      expectedExit: false,
      abortStart: null,
      queue: Promise.resolve(),
    });
  }

  start(spaceId: string): Promise<void> {
    const s = this.state(spaceId);
    return this.serialize(s, () => this.startNow(s));
  }

  stop(spaceId: string, opts: { graceSeconds: number }): Promise<void> {
    const s = this.spaces.get(spaceId);
    return s ? this.serialize(s, () => this.stopNow(s, opts.graceSeconds, "stopped")) : Promise.resolve();
  }

  restart(spaceId: string, reason: RestartReason): Promise<void> {
    const s = this.state(spaceId);
    return this.serialize(s, async () => {
      // Planned restarts give running work a short grace, like a VM stop would.
      await this.stopNow(s, 5, "restarting", reason);
      await this.startNow(s);
    });
  }

  /** A space this runtime hasn't been asked to prepare yet is simply stopped: listing spaces never fails on it. */
  status(spaceId: string): SpaceVmStatus {
    return this.spaces.get(spaceId)?.status ?? "stopped";
  }

  agent(spaceId: string): GuestAgentClient {
    return this.state(spaceId).client;
  }

  /** The agent's process id, for supervision and for tests that kill it. */
  agentPid(spaceId: string): number | undefined {
    return this.state(spaceId).child?.pid;
  }

  /** Drops the current connection; the agent notices and dials again. */
  disconnectAgent(spaceId: string): void {
    this.state(spaceId).client.disconnect();
  }

  metrics(spaceId: string): VmMetrics {
    const s = this.state(spaceId);
    const pid = s.child?.pid;
    const { rssBytes, cpuSeconds } = pid ? processUsage(pid) : { rssBytes: 0, cpuSeconds: 0 };
    return { rssBytes, cpuSeconds, diskBytes: directorySize(s.root) };
  }

  async destroy(spaceId: string, opts: { keepData: boolean }): Promise<void> {
    await this.stop(spaceId, { graceSeconds: 0 });
    this.spaces.delete(spaceId);
    if (!opts.keepData) await this.removeData(spaceId);
  }

  async removeData(spaceId: string): Promise<void> {
    // The shared space folder can be elsewhere. Only remove this runtime's own directory.
    rmSync(join(this.opts.baseDir, spaceId), { recursive: true, force: true });
  }

  on<K extends RuntimeEventKind>(
    event: K,
    handler: (e: Extract<RuntimeEvent, { kind: K }>) => void,
  ): Unsubscribe {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as (e: never) => void);
    return () => set.delete(handler as (e: never) => void);
  }

  // -- internals ----------------------------------------------------------

  private state(spaceId: string): SpaceState {
    const s = this.spaces.get(spaceId);
    if (!s)
      throw new ApiError("space_offline", "This space is stopped. Start it from Runtime settings to use it.");
    return s;
  }

  private serialize<T>(s: SpaceState, fn: () => Promise<T>): Promise<T> {
    const run = s.queue.then(fn, fn);
    s.queue = run.catch(() => undefined);
    return run;
  }

  private emit<E extends RuntimeEvent>(e: E): void {
    for (const h of [...(this.handlers.get(e.kind) ?? [])]) (h as (e: E) => void)(e);
  }

  private setStatus(s: SpaceState, status: SpaceVmStatus, reason?: RestartReason): void {
    if (s.status === status) return;
    const previous = s.status;
    s.status = status;
    this.emit({ kind: "status", spaceId: s.spec.spaceId, status, previous, ...(reason ? { reason } : {}) });
  }

  private endpoint(s: SpaceState): string {
    // Windows has no Unix sockets worth using here: a named pipe opened from Go is a synchronous handle, where a
    // pending read blocks every write, so the agent dials a loopback port instead (the token authenticates it).
    if (os.platform() === "win32") return "127.0.0.1:0";
    this.socketDir ??= mkdtempSync(join(os.tmpdir(), "tpg-"));
    const name = createHash("sha1").update(s.spec.spaceId).digest("hex").slice(0, 12);
    return join(this.socketDir, `${name}.sock`);
  }

  private async startNow(s: SpaceState): Promise<void> {
    if (s.status === "running" || s.status === "starting") return;
    if (s.restartTimer) {
      clearTimeout(s.restartTimer);
      s.restartTimer = null;
    }
    this.setStatus(s, "starting");
    s.expectedExit = false;
    s.token = randomBytes(32).toString("hex");
    const endpoint = this.endpoint(s);
    const spaceId = s.spec.spaceId;

    // Listen first so the agent's first dial cannot arrive before we are ready.
    const authenticated = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new ApiError(
              "unavailable",
              `The guest agent for ${spaceId} did not connect within ${this.opts.connectTimeoutMs} ms.`,
            ),
          ),
        this.opts.connectTimeoutMs,
      );
      const settle = (fn: () => void) => {
        clearTimeout(timer);
        s.abortStart = null;
        fn();
      };
      s.abortStart = (err) => settle(() => reject(err));
      const server = net.createServer((socket) => {
        s.client.accept(socket, s.token).then(
          () => settle(resolve),
          () => {
            // A rejected connection (wrong token, a second connection) does not fail the start.
          },
        );
      });
      s.server = server;
      server.once("error", (err) => settle(() => reject(err)));
      removeEndpoint(endpoint);
      server.listen(os.platform() === "win32" ? { host: "127.0.0.1", port: 0 } : endpoint, () => {
        try {
          const bound = server.address();
          this.spawnAgent(s, typeof bound === "object" && bound ? `127.0.0.1:${bound.port}` : endpoint);
        } catch (err) {
          settle(() => reject(err));
        }
      });
    });

    try {
      await authenticated;
    } catch (err) {
      s.expectedExit = true;
      await this.killAgent(s);
      await this.closeServer(s, endpoint);
      this.setStatus(s, "stopped");
      throw err;
    }
    this.setStatus(s, "running");
  }

  private spawnAgent(s: SpaceState, endpoint: string): void {
    const spaceId = s.spec.spaceId;
    const child = spawn(this.opts.guestBinary, ["-mode", "host"], {
      // An explicit environment, not the server's: the agent gets only what it
      // needs, and the token reaches it through here alone.
      env: {
        ...baseAgentEnv(),
        ...this.opts.agentEnv,
        TP_GUEST_TOKEN: s.token,
        TP_GUEST_SOCKET: endpoint,
        TP_GUEST_ROOT: s.root,
        ...(s.spec.folder ? { TP_GUEST_SPACE_DIR: s.spec.folder } : {}),
        TP_GUEST_IMAGE_VERSION: s.spec.imageVersion,
        // Host mode has no virtio-fs, so granted folders are paths the agent maps at /mnt/<name>.
        ...(s.spec.folders.length > 0
          ? {
              TP_GUEST_HOST_SHARES: JSON.stringify(
                s.spec.folders.map((f) => ({ name: f.mountName, path: f.hostPath, readOnly: f.readOnly })),
              ),
            }
          : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    s.child = child;
    const log = this.opts.log;
    let buffered = "";
    const onLog = (chunk: Buffer) => {
      if (!log) return;
      buffered += chunk.toString("utf8");
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) if (line) log(spaceId, line);
    };
    child.stdout?.on("data", onLog);
    child.stderr?.on("data", onLog);
    child.once("error", () => {
      // spawn failures surface as an exit below or the connect timeout.
    });
    child.once("exit", (code, signal) => this.agentExited(s, child, code, signal));
  }

  private agentExited(
    s: SpaceState,
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (s.child !== child) return;
    s.child = null;
    if (s.expectedExit) return;
    s.abortStart?.(new ApiError("unavailable", "The guest agent stopped before it connected."));
    const now = (this.opts.now ?? Date.now)();
    s.crashes = s.crashes.filter((t) => now - t < this.opts.crashWindowMs);
    s.crashes.push(now);
    const willRestart = s.crashes.length < this.opts.maxCrashes;
    this.emit({
      kind: "crash",
      spaceId: s.spec.spaceId,
      crashesInWindow: s.crashes.length,
      willRestart,
      detail: signal
        ? `The guest agent was killed by ${signal}.`
        : `The guest agent exited with code ${String(code)}.`,
    });
    void this.serialize(s, async () => {
      await this.closeServer(s, this.endpoint(s));
      if (!willRestart) {
        this.setStatus(s, "crashed");
        return;
      }
      this.setStatus(s, "restarting", "crash");
      await new Promise<void>((resolve) => {
        s.restartTimer = setTimeout(resolve, this.opts.restartDelayMs);
      });
      s.restartTimer = null;
      // A stop or destroy during the pause wins over the restart.
      if (s.status !== "restarting") return;
      await this.startNow(s).catch(() => undefined);
    });
  }

  private async stopNow(
    s: SpaceState,
    graceSeconds: number,
    finalStatus: SpaceVmStatus,
    reason?: RestartReason,
  ): Promise<void> {
    if (s.restartTimer) {
      clearTimeout(s.restartTimer);
      s.restartTimer = null;
    }
    const endpoint = this.endpoint(s);
    if (!s.child) {
      await this.closeServer(s, endpoint);
      this.setStatus(s, finalStatus, reason);
      return;
    }
    this.setStatus(s, "stopping", reason);
    s.expectedExit = true;
    const child = s.child;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    if (s.client.connected) {
      // The agent stops the processes with SIGTERM, waits, then SIGKILLs, and exits.
      await s.client.shutdown(graceSeconds).catch(() => undefined);
    } else {
      child.kill("SIGTERM");
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), (graceSeconds + 5) * 1000);
    await exited;
    clearTimeout(timer);
    await this.closeServer(s, endpoint);
    this.setStatus(s, finalStatus, reason);
  }

  private async killAgent(s: SpaceState): Promise<void> {
    const child = s.child;
    if (!child) return;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
  }

  private closeServer(s: SpaceState, endpoint: string): Promise<void> {
    const server = s.server;
    s.server = null;
    s.client.disconnect();
    return new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => {
        removeEndpoint(endpoint);
        resolve();
      });
    });
  }
}

/** Clears a stale Unix socket file. Windows listens on a loopback port, which goes with its server. */
function removeEndpoint(endpoint: string): void {
  if (os.platform() === "win32") return;
  rmSync(endpoint, { force: true });
}
