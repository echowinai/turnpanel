import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { realpath, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { ApiError, type SpaceVmStatus } from "@turnpanel/api";
import { mkdirShared } from "../spaces/shared-files.js";
import { GuestAgentConnection, type GuestClientOptions } from "./guest-client.js";
import {
  buildSandboxConfig,
  buildVmmConfig,
  CAPABILITY_HELP,
  CONTAINER_HELP,
  containerCapabilities,
  containerDataPath,
  dataDiskPath,
  detectCapabilities,
  gpuWindowMiB,
  type HostProbes,
  realProbes,
  runDirPath,
  type SandboxProbe,
  spaceFolderPath,
  type VmLayout,
  validateFolders,
} from "./libkrun-config.js";
import { processUsage } from "./process-usage.js";
import {
  clearRunState,
  decideReattach,
  isOurs,
  type ProcessProbe,
  type RunState,
  readRunState,
  systemProbe,
  writeRunState,
} from "./run-state.js";
import {
  type GuestAgentClient,
  NO_BASE_IMAGE,
  type RestartReason,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeEventKind,
  type SpaceRuntime,
  type SpaceSpec,
  type Unsubscribe,
  type VmMetrics,
} from "./types.js";

export interface LibkrunRuntimeOptions {
  /** TurnPanel's data folder: `<data>` in architecture.md section 3. */
  dataDir: string;
  /** The built, signed `turnpanel-vmm` (apps/vmm/build.sh). */
  vmmBinary: string;
  /** `gvproxy`, from containers/gvisor-tap-vsock. */
  gvproxyBinary: string;
  /** The base image file for a version. Default `<data>/images/<imageVersion>.img`. */
  imagePath?: (imageVersion: string) => string;
  /**
   * Where the short-named Unix sockets go. A socket path must fit in about 100 bytes, so the
   * default is `<data>/run`, or the OS temp folder if that would be too long.
   */
  socketRoot?: string;
  /** Where each VM's console and helper logs go. Default `<data>/node/logs`. */
  logDir?: string;
  /**
   * The host port of the egress proxy for a space, or undefined while there is none.
   * TODO(egress proxy): the proxy is separate work (vm-networking.md section 3). Until it exists
   * members' outbound web traffic is blocked inside the VM.
   */
  egressProxyPort?: (spaceId: string) => number | undefined;
  /** Extra environment for the helper, turnpanel-vmm or turnpanel-sandbox (for example TP_LIBKRUNFW_DIR). */
  vmmEnv?: Record<string, string>;
  /** Home folder, which a share may never be (space-runtime.md section 5). Default `os.homedir()`. */
  home?: string;
  /** Host and process questions; replaced in tests. */
  probes?: HostProbes;
  processes?: ProcessProbe;
  /** Crashes inside `crashWindowMs` that stop the restarts (space-runtime.md section 3). */
  maxCrashes?: number;
  crashWindowMs?: number;
  restartDelayMs?: number;
  /** How long a started or adopted VM may take for its guest agent to connect. */
  connectTimeoutMs?: number;
  /** How often adopted processes are checked for being alive. */
  watchIntervalMs?: number;
  /**
   * How long a running VM's guest agent may stay disconnected before the VM is taken for hung and restarted. The
   * agent redials within a few seconds of losing its connection, so this is only reached when it can't.
   */
  reconnectGraceMs?: number;
  /** Passed to the guest connection; replaced in tests. */
  guestClient?: GuestClientOptions;
  /** Runtime messages (not the VM's console); the server routes them to the node log. */
  log?: (spaceId: string, line: string) => void;
  now?: () => number;
  /**
   * Run containers with `turnpanel-sandbox` in place of VMs with `turnpanel-vmm` (space-runtime.md section 9). The
   * supervision is the same; the helper, its configuration, the data folder and the capabilities differ.
   */
  container?: {
    sandboxBinary: string;
    /** The helper's `--probe`, asked once; replaced in tests. */
    probe?: () => SandboxProbe | undefined;
  };
  /**
   * Linux VMs: start `turnpanel-vmm` through `turnpanel-sandbox vmm`, as root in a user namespace mapped like a
   * container's, so the VM's virtio-fs can make files in /space as the guest's users (space-runtime.md section 2).
   * Without it only the guest's root can.
   */
  vmmUserNamespace?: { sandboxBinary: string };
}

interface SpaceState {
  spec: SpaceSpec;
  status: SpaceVmStatus;
  client: GuestAgentConnection;
  runDir: string;
  socketDir: string;
  internalPort: number;
  token: string;
  vmmPid: number;
  gvproxyPid: number;
  vmmChild: ChildProcess | null;
  gvproxyChild: ChildProcess | null;
  server: net.Server | null;
  watch: NodeJS.Timeout | null;
  crashes: number[];
  restartTimer: NodeJS.Timeout | null;
  /** Whether the VM should be running: from a start (or a VM taken over) until a stop. Recovery never overrides a stop. */
  wanted: boolean;
  /** Runs while a running VM's agent is disconnected; when it fires the VM is restarted. */
  lostTimer: NodeJS.Timeout | null;
  /** Set while we are the ones ending the VM, so its exit is not a crash. */
  expectedExit: boolean;
  abortStart: ((err: ApiError) => void) | null;
  queue: Promise<unknown>;
}

// The helpers get an explicit environment, not the server's (only packages/config reads that).
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const VMM_NAME = "turnpanel-vmm";
const SANDBOX_NAME = "turnpanel-sandbox";
const GVPROXY_NAME = "gvproxy";
/** How long the VM helper gets after SIGTERM: its own grace for what it runs (10 seconds) and some to spare. */
const HELPER_STOP_MS = 15_000;
/** How often a container's data folder is measured: it has no disk image whose size says it (space-runtime.md §9.3). */
const USAGE_EVERY_MS = 5 * 60_000;

/**
 * Runs each regular space as a libkrun VM in its own `turnpanel-vmm` process, with its own
 * `gvproxy` for the network (space-runtime.md, vm-networking.md). The server never loads libkrun;
 * the two helper processes outlive a server restart and are found again from `<space>/run/`.
 */
export class LibkrunRuntime implements SpaceRuntime {
  private readonly spaces = new Map<string, SpaceState>();
  private readonly handlers = new Map<RuntimeEventKind, Set<(e: never) => void>>();
  private readonly probes: HostProbes;
  private readonly procs: ProcessProbe;
  /** The helper this runtime starts, and the program name supervision looks for. */
  private readonly helper: { binary: string; name: string };
  /** What starts a space's helper: the helper itself, or a VM's through turnpanel-sandbox (vmmUserNamespace). */
  private readonly launch: { binary: string; args: string[] };
  private sandboxProbe: SandboxProbe | undefined | null = null;
  private readonly usage = new Map<string, { bytes: number; at: number }>();
  private readonly opts: LibkrunRuntimeOptions &
    Required<
      Pick<
        LibkrunRuntimeOptions,
        | "maxCrashes"
        | "crashWindowMs"
        | "restartDelayMs"
        | "connectTimeoutMs"
        | "watchIntervalMs"
        | "reconnectGraceMs"
      >
    >;

  constructor(options: LibkrunRuntimeOptions) {
    this.opts = {
      maxCrashes: 3,
      crashWindowMs: 10 * 60_000,
      restartDelayMs: 1_000,
      connectTimeoutMs: 120_000,
      watchIntervalMs: 1_000,
      reconnectGraceMs: 30_000,
      ...options,
    };
    this.probes =
      options.probes ??
      realProbes(options.vmmBinary, (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" }));
    this.procs = options.processes ?? systemProbe;
    this.helper = options.container
      ? { binary: options.container.sandboxBinary, name: SANDBOX_NAME }
      : { binary: options.vmmBinary, name: VMM_NAME };
    // The wrapper's command line still names turnpanel-vmm, so a VM is recognised as ours either way.
    this.launch =
      !options.container && options.vmmUserNamespace
        ? { binary: options.vmmUserNamespace.sandboxBinary, args: ["vmm", options.vmmBinary] }
        : { binary: this.helper.binary, args: [] };
  }

  /** Whether this runtime runs containers rather than VMs. */
  get containers(): boolean {
    return this.opts.container !== undefined;
  }

  capabilities(): RuntimeCapabilities {
    if (!this.opts.container) return { ...detectCapabilities(this.probes), containers: false };
    if (this.sandboxProbe === null) {
      const probe = this.opts.container.probe ?? (() => probeSandbox(this.helper.binary));
      this.sandboxProbe = probe();
    }
    return {
      vms: false,
      maxVcpus: this.probes.cpus,
      memoryMiB: this.probes.totalMemMiB,
      gpu: false,
      ...containerCapabilities(this.sandboxProbe),
    };
  }

  /**
   * The host side of `turnpanel.internal` for a space (api.md section 2): the server must serve its
   * API on this address with the "internal" listener, which accepts job and run tokens only.
   * Inside the VM, `http://turnpanel.internal/` reaches it through gvproxy. The port is chosen once,
   * when the space is first ensured, and kept.
   */
  internalListener(spaceId: string): { host: "127.0.0.1"; port: number; guestUrl: string } {
    return {
      host: "127.0.0.1",
      port: this.state(spaceId).internalPort,
      guestUrl: "http://turnpanel.internal",
    };
  }

  /** The gvproxy services socket of a space whose VM is running, for forwarding its ports (previews, login callbacks). */
  apiSocket(spaceId: string): string | undefined {
    const s = this.spaces.get(spaceId);
    return s && s.status === "running" ? socketPaths(s.socketDir).apiSocket : undefined;
  }

  async ensure(spec: SpaceSpec): Promise<void> {
    const problem = validateFolders(spec.folders);
    if (problem) throw new ApiError("invalid_input", problem);
    const { dataDir } = this.opts;
    const runDir = runDirPath(dataDir, spec.spaceId);
    const disk = dataDiskPath(dataDir, spec.spaceId);
    for (const d of [runDir, dirname(disk)]) mkdirSync(d, { recursive: true });
    // The space's folder is shared into the sandbox as /space, so it is opened to everyone there.
    const spaceFolder = spaceFolderPath(dataDir, spec.spaceId, spec);
    mkdirShared(spaceFolder, dirname(spaceFolder));
    // A container's data is a folder with no size of its own; a VM's a sparse disk whose size is the quota.
    if (this.containers) mkdirSync(containerDataPath(dataDir, spec.spaceId), { recursive: true });
    else growDataDisk(disk, spec.diskGiB);

    const existing = this.spaces.get(spec.spaceId);
    if (existing) {
      existing.spec = spec;
      return;
    }
    const s: SpaceState = {
      spec,
      status: "stopped",
      client: new GuestAgentConnection(this.opts.guestClient),
      runDir,
      socketDir: this.socketDirFor(spec.spaceId),
      internalPort: await internalPortFor(runDir),
      token: "",
      vmmPid: 0,
      gvproxyPid: 0,
      vmmChild: null,
      gvproxyChild: null,
      server: null,
      watch: null,
      crashes: [],
      restartTimer: null,
      lostTimer: null,
      wanted: false,
      expectedExit: false,
      abortStart: null,
      queue: Promise.resolve(),
    };
    this.spaces.set(spec.spaceId, s);
    s.client.onConnection((up) => this.connectionChanged(s, up));

    // A VM that outlived the previous server: take it over instead of starting another.
    const decision = decideReattach(readRunState(runDir), this.procs, {
      vmm: this.helper.name,
      gvproxy: GVPROXY_NAME,
    });
    // Only worth a line when a VM is taken over or cleaned up; "none" is every fresh start.
    if (decision.kind !== "none") this.log(spec.spaceId, `Earlier run: ${decision.kind}.`);
    if (decision.kind === "adopt") {
      s.wanted = true;
      this.setStatus(s, "starting");
      void this.serialize(s, () => this.adoptNow(s, decision.state));
    } else {
      if (decision.kind === "cleanup") {
        for (const pid of decision.pids) this.procs.kill(pid, "SIGKILL");
        this.log(spec.spaceId, `Ended ${decision.pids.length} leftover process(es) from an earlier run.`);
      }
      clearRunState(runDir);
    }
  }

  start(spaceId: string): Promise<void> {
    const s = this.state(spaceId);
    s.wanted = true;
    return this.serialize(s, () => {
      // Starting by hand after the three-crash limit gives the space a fresh count.
      if (s.status === "crashed") s.crashes = [];
      return this.startNow(s);
    });
  }

  stop(spaceId: string, opts: { graceSeconds: number }): Promise<void> {
    const s = this.spaces.get(spaceId);
    if (!s) return this.stopLeftovers(spaceId);
    s.wanted = false;
    return this.serialize(s, () => this.stopNow(s, opts.graceSeconds, "stopped"));
  }

  restart(spaceId: string, reason: RestartReason): Promise<void> {
    const s = this.state(spaceId);
    s.wanted = true;
    return this.serialize(s, async () => {
      await this.stopNow(s, 30, "restarting", reason);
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

  metrics(spaceId: string): VmMetrics {
    const s = this.state(spaceId);
    const { rssBytes, cpuSeconds } = s.vmmPid ? processUsage(s.vmmPid) : { rssBytes: 0, cpuSeconds: 0 };
    if (this.containers) return { rssBytes, cpuSeconds, diskBytes: this.containerUsage(spaceId) };
    let diskBytes = 0;
    try {
      // The data disk is sparse: what counts is the blocks it really uses.
      diskBytes = statSync(dataDiskPath(this.opts.dataDir, spaceId)).blocks * 512;
    } catch {
      // No disk yet.
    }
    return { rssBytes, cpuSeconds, diskBytes };
  }

  async destroy(spaceId: string, opts: { keepData: boolean }): Promise<void> {
    await this.stop(spaceId, { graceSeconds: 0 });
    if (this.spaces.has(spaceId)) await this.stopLeftovers(spaceId);
    await assertUnmounted(dirname(runDirPath(this.opts.dataDir, spaceId)));
    this.spaces.delete(spaceId);
    this.usage.delete(spaceId);
    // Keep the run directory until the other runtime resources are gone so a sweep can find it after a crash.
    rmSync(this.socketDirFor(spaceId), { recursive: true, force: true });
    rmSync(runDirPath(this.opts.dataDir, spaceId), { recursive: true, force: true });
    if (!opts.keepData) await this.removeData(spaceId);
  }

  async removeData(spaceId: string, _sandbox?: SpaceSpec["sandbox"], scope?: "space"): Promise<void> {
    const disks = dirname(dataDiskPath(this.opts.dataDir, spaceId));
    const dir = scope === "space" ? dirname(disks) : disks;
    await assertUnmounted(dir);
    if (scope !== "space" && this.containers && existsSync(containerDataPath(this.opts.dataDir, spaceId))) {
      await this.runHelper(["remove", disks]);
      return;
    }
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      const { code, path } = error as NodeJS.ErrnoException;
      const binary = this.containers ? this.helper.binary : this.opts.vmmUserNamespace?.sandboxBinary;
      if (process.platform !== "linux" || !binary || (code !== "EACCES" && code !== "EPERM")) throw error;
      // Both Linux sandbox kinds can write files as subordinate users in the shared space folder.
      try {
        await this.runHelper(["remove", dir], binary);
      } catch (cause) {
        throw Object.assign(
          new Error(`Namespace cleanup failed for ${path ?? dir}: ${String(cause)}`, { cause }),
          {
            code,
            path,
          },
        );
      }
    }
  }

  private async stopLeftovers(spaceId: string): Promise<void> {
    const run = runDirPath(this.opts.dataDir, spaceId);
    const socket = socketPaths(this.socketDirFor(spaceId)).netSocket;
    const config = join(run, this.containers ? "sandbox.json" : "vm.json");
    const saved = readRunState(run);
    const onDisk = saved || existsSync(config) || existsSync(dirname(socket));
    const candidates =
      (onDisk ? this.procs.list?.() : undefined) ??
      [saved?.vmmPid, saved?.gvproxyPid].flatMap((pid) => {
        if (!pid || pid < 0) return [];
        const command = this.procs.commandLine(pid);
        return command ? [{ pid, command }] : [];
      });
    const matches = (command: string, network: boolean) => {
      if (network) {
        const prefix = command.split(` -listen-vfkit unixgram://${socket} `)[0] ?? "";
        return prefix !== command && isHelperCommand(prefix, GVPROXY_NAME);
      }
      const suffix = ` ${config}`;
      if (!command.endsWith(suffix)) return false;
      const prefix = command.slice(0, -suffix.length);
      const wrapper = prefix.indexOf(" vmm ");
      return (
        (isHelperCommand(prefix, this.helper.name) && !prefix.includes(" vmm ")) ||
        (!this.containers &&
          wrapper > 0 &&
          isHelperCommand(prefix.slice(0, wrapper), SANDBOX_NAME) &&
          isHelperCommand(prefix.slice(wrapper + " vmm ".length), VMM_NAME))
      );
    };
    const errors: unknown[] = [];
    for (const network of [false, true]) {
      for (const { pid, command } of candidates) {
        if (pid <= 0 || !matches(command, network)) continue;
        const gone = () => !this.procs.isAlive(pid) || !matches(this.procs.commandLine(pid) ?? "", network);
        try {
          if (gone()) continue;
          this.procs.kill(pid, "SIGTERM");
          if (await waitFor(gone, network ? 3_000 : HELPER_STOP_MS, 50)) continue;
          this.procs.kill(pid, "SIGKILL");
          if (!(await waitFor(gone, 3_000, 50))) throw new Error(`Process ${pid} is still running.`);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (this.containers && process.platform === "linux" && existsSync(this.helper.binary)) {
      try {
        await this.runHelper(["cleanup", spaceId]);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) throw new AggregateError(errors, "Some sandbox processes could not be stopped.");
  }

  /** The last measured size of a container's data folder, measured again in the background when it is old. */
  private containerUsage(spaceId: string): number {
    const known = this.usage.get(spaceId);
    const now = (this.opts.now ?? Date.now)();
    if (!known || now - known.at > USAGE_EVERY_MS) {
      this.usage.set(spaceId, { bytes: known?.bytes ?? 0, at: now });
      void this.runHelper(["usage", containerDataPath(this.opts.dataDir, spaceId)]).then(
        (out) => {
          const bytes = Number(out.trim());
          if (Number.isFinite(bytes)) this.usage.set(spaceId, { bytes, at: now });
        },
        (err: unknown) => this.log(spaceId, `Measuring the data folder failed: ${(err as Error).message}`),
      );
    }
    return known?.bytes ?? 0;
  }

  private runHelper(args: string[], binary = this.helper.binary): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        binary,
        args,
        { timeout: 120_000, env: { PATH: DEFAULT_PATH, ...this.opts.vmmEnv } },
        (err, out, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve(out)),
      );
    });
  }

  /**
   * Stops supervising and leaves every VM running: for a server shutdown or restart. A new runtime
   * over the same data folder finds the VMs again from their run folders and takes them over
   * (space-runtime.md section 2).
   */
  async detach(): Promise<void> {
    for (const s of this.spaces.values()) {
      s.wanted = false;
      s.expectedExit = true;
      if (s.restartTimer) clearTimeout(s.restartTimer);
      s.restartTimer = null;
      this.clearLost(s);
      if (s.watch) clearInterval(s.watch);
      s.watch = null;
      await this.closeListener(s);
      s.vmmChild?.removeAllListeners("exit");
      s.gvproxyChild?.removeAllListeners("exit");
    }
    this.spaces.clear();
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

  /** The VMM process id, for supervision and for tests that kill it. */
  vmmPid(spaceId: string): number | undefined {
    return this.state(spaceId).vmmPid || undefined;
  }

  /** Where the guest console (kernel and tp-guest output) is written. */
  consoleLogPath(spaceId: string): string {
    return join(this.logDir(), `${spaceId}-console.log`);
  }

  /** Drops the current connection; the agent notices and dials again. */
  disconnectAgent(spaceId: string): void {
    this.state(spaceId).client.disconnect();
  }

  // -- internals ----------------------------------------------------------

  private state(spaceId: string): SpaceState {
    const s = this.spaces.get(spaceId);
    if (!s) {
      throw new ApiError("space_offline", "This space is stopped. Start it from Runtime settings to use it.");
    }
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

  private log(spaceId: string, line: string): void {
    this.opts.log?.(spaceId, line);
  }

  private logDir(): string {
    return this.opts.logDir ?? join(this.opts.dataDir, "node", "logs");
  }

  private imagePath(version: string): string {
    return this.opts.imagePath?.(version) ?? join(this.opts.dataDir, "images", `${version}.img`);
  }

  private socketDirFor(spaceId: string): string {
    const name = createHash("sha1").update(`${this.opts.dataDir}\n${spaceId}`).digest("hex").slice(0, 10);
    const preferred = join(this.opts.socketRoot ?? join(this.opts.dataDir, "run"), name);
    // The longest socket path used below is "g/g.sock"; stay well under the 104-byte limit.
    if (preferred.length + "/g/g.sock".length <= 90) return preferred;
    return join(os.tmpdir(), `tpv-${process.getuid?.() ?? 0}`, name);
  }

  private layout(s: SpaceState): VmLayout {
    const egress = this.opts.egressProxyPort?.(s.spec.spaceId);
    const vram = s.spec.gpu ? this.gpuWindow(s.spec) : 0;
    return {
      spaceId: s.spec.spaceId,
      spec: s.spec,
      dataDir: this.opts.dataDir,
      baseImage: this.imagePath(s.spec.imageVersion),
      socketDir: s.socketDir,
      consoleLog: this.consoleLogPath(s.spec.spaceId),
      internalPort: s.internalPort,
      ...(egress ? { egressPort: egress } : {}),
      ...(vram > 0 ? { gpuVramMiB: vram } : {}),
    };
  }

  /** The GPU window for a space that asked for the GPU; 0, with the reason logged, when it can't have one. */
  private gpuWindow(spec: SpaceSpec): number {
    if (this.containers) return 0;
    const caps = this.capabilities();
    if (!caps.gpu) {
      this.log(spec.spaceId, "This node's libkrun has no GPU device, so the space starts without the GPU.");
      return 0;
    }
    const vram = gpuWindowMiB(spec.memoryMiB, caps.memoryMiB);
    if (vram === 0)
      this.log(spec.spaceId, "The space's memory leaves no room for the GPU, so it starts without it.");
    return vram;
  }

  /** Refuses early, with what to do about it, when this node cannot run the VM. */
  private assertCanStart(s: SpaceState): void {
    const caps = this.capabilities();
    if (this.containers && !caps.containers) {
      const why = caps.containerReason ?? "helper_missing";
      throw new ApiError("unavailable", `This node cannot run containers (${why}). ${CONTAINER_HELP[why]}`);
    }
    if (!this.containers && !caps.vms) {
      throw new ApiError(
        "unavailable",
        `This node cannot run space VMs (${caps.reason ?? "unknown"}). ${caps.reason ? CAPABILITY_HELP[caps.reason] : ""}`.trim(),
      );
    }
    if (!existsSync(this.opts.gvproxyBinary)) {
      throw new ApiError(
        "unavailable",
        `gvproxy was not found at ${this.opts.gvproxyBinary}. Install it (macOS: brew tap slp/krun && brew install slp/krun/gvproxy) or set its path in the runtime settings.`,
      );
    }
    if (s.spec.imageVersion === NO_BASE_IMAGE) {
      throw new ApiError(
        "unavailable",
        "This computer is still getting the environment spaces run on (the base image). The space starts by itself once it is here.",
      );
    }
    const image = this.imagePath(s.spec.imageVersion);
    if (!existsSync(image)) {
      throw new ApiError(
        "not_found",
        `The base image ${s.spec.imageVersion} is not on this computer yet (looked for ${image}). The space starts by itself once it is downloaded; in a build from source, make it with images/base/build.sh.`,
      );
    }
  }

  private async startNow(s: SpaceState): Promise<void> {
    if (s.status === "running" || s.status === "starting") return;
    if (s.restartTimer) {
      clearTimeout(s.restartTimer);
      s.restartTimer = null;
    }
    this.assertCanStart(s);
    const spaceId = s.spec.spaceId;
    this.setStatus(s, "starting");
    s.expectedExit = false;
    try {
      mkdirSync(s.socketDir, { recursive: true, mode: 0o700 });
      mkdirSync(this.logDir(), { recursive: true });
      s.token = randomBytes(32).toString("hex");
      const paths = socketPaths(s.socketDir);
      const input = { layout: this.layout(s), home: this.opts.home ?? os.homedir(), ...paths };
      const config = this.containers ? buildSandboxConfig(input) : buildVmmConfig(input);
      const configFile = join(s.runDir, this.containers ? "sandbox.json" : "vm.json");
      writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
      await this.checkConfig(configFile);

      const authenticated = this.listenForGuest(s, paths.guestSocket);
      this.spawnGvproxy(s, paths);
      await waitFor(() => existsSync(paths.netSocket) || s.gvproxyPid === 0, 10_000, 25);
      if (s.gvproxyPid === 0) {
        throw new ApiError(
          "unavailable",
          `gvproxy stopped right after it started. See ${this.helperLog(spaceId, "gvproxy")} for why.`,
        );
      }
      this.spawnVmm(s, configFile);
      writeRunState(s.runDir, {
        version: 1,
        vmmPid: s.vmmPid,
        gvproxyPid: s.gvproxyPid,
        guestSocket: paths.guestSocket,
        netSocket: paths.netSocket,
        apiSocket: paths.apiSocket,
        token: s.token,
        imageVersion: s.spec.imageVersion,
        startedAt: new Date((this.opts.now ?? Date.now)()).toISOString(),
      });
      await authenticated;
    } catch (err) {
      s.expectedExit = true;
      await this.endProcesses(s, 0);
      await this.closeListener(s);
      clearRunState(s.runDir);
      this.setStatus(s, "stopped");
      throw err;
    }
    this.watchProcesses(s);
    this.setStatus(s, "running");
  }

  /** Takes over the processes a previous server left running and waits for the agent to redial. */
  private async adoptNow(s: SpaceState, state: RunState): Promise<void> {
    if (s.status !== "starting") return;
    s.token = state.token;
    s.vmmPid = state.vmmPid;
    s.gvproxyPid = state.gvproxyPid;
    s.expectedExit = false;
    try {
      const authenticated = this.listenForGuest(s, state.guestSocket);
      await authenticated;
    } catch (err) {
      // The VM is alive but its agent never came back: nothing can be trusted about it. End it; start() begins again.
      this.log(s.spec.spaceId, `The running VM did not reconnect (${(err as Error).message}); ending it.`);
      s.expectedExit = true;
      await this.endProcesses(s, 0);
      await this.closeListener(s);
      clearRunState(s.runDir);
      this.setStatus(s, "stopped");
      return;
    }
    this.watchProcesses(s);
    this.setStatus(s, "running");
    this.log(s.spec.spaceId, "Reconnected to the VM that kept running.");
    // The previous server turned the cgroup controllers off as it exited (releaseCgroups), which took this
    // container's limits with them: give them back.
    if (this.containers)
      void this.runHelper(["relimit", join(s.runDir, "sandbox.json")]).catch((err: unknown) =>
        this.log(s.spec.spaceId, `Restoring the container's limits failed: ${(err as Error).message}`),
      );
    if (this.imageReplacedSince(s, state)) {
      // The image was rebuilt under the same version name (a build from source) while this VM ran on
      // the old file, so its guest agent is older than the image says. Boot it on the new one.
      this.log(
        s.spec.spaceId,
        "The base image was rebuilt after this VM started; restarting it on the new one.",
      );
      void this.restart(s.spec.spaceId, "image_update").catch((err: unknown) =>
        this.log(s.spec.spaceId, `Restarting on the rebuilt image failed: ${(err as Error).message}`),
      );
    }
  }

  private imageReplacedSince(s: SpaceState, state: RunState): boolean {
    if (state.imageVersion !== s.spec.imageVersion) return false;
    try {
      return statSync(this.imagePath(s.spec.imageVersion)).mtimeMs > Date.parse(state.startedAt);
    } catch {
      return false;
    }
  }

  private checkConfig(configFile: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const env = { PATH: DEFAULT_PATH, ...this.opts.vmmEnv };
      execFile(this.helper.binary, ["--check", configFile], { timeout: 15_000, env }, (err, _out, stderr) => {
        if (!err) return resolve();
        const code: unknown = (err as { code?: unknown }).code;
        const message = stderr.replace(/^turnpanel-(vmm|sandbox):\s*/, "").trim() || err.message;
        // Exit code 3 is a refused share (space-runtime.md section 5): the person's request is the problem.
        reject(new ApiError(code === 3 ? "forbidden" : "invalid_input", message));
      });
    });
  }

  private listenForGuest(s: SpaceState, socketPath: string): Promise<void> {
    const spaceId = s.spec.spaceId;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          settle(() =>
            reject(
              new ApiError(
                "unavailable",
                `The guest agent for ${spaceId} did not connect within ${Math.round(this.opts.connectTimeoutMs / 1000)} seconds. See ${this.consoleLogPath(spaceId)} for what the VM printed.`,
              ),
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
      mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
      rmSync(socketPath, { force: true });
      server.listen(socketPath);
    });
  }

  private spawnGvproxy(s: SpaceState, p: ReturnType<typeof socketPaths>): void {
    rmSync(p.netSocket, { force: true });
    rmSync(p.apiSocket, { force: true });
    const log = openSync(this.helperLog(s.spec.spaceId, "gvproxy"), "a");
    const child = spawn(
      this.opts.gvproxyBinary,
      [
        "-listen-vfkit",
        `unixgram://${p.netSocket}`,
        // The services API is how previews and login callbacks forward a guest port (vm-networking.md sections 5 and 6).
        "-services",
        `unix://${p.apiSocket}`,
        "-mtu",
        "1500",
        // gvproxy listens on a fixed local port (2222) for SSH into the guest unless told not to; a
        // second space's gvproxy would fail to start. TurnPanel never uses it.
        "-ssh-port",
        "-1",
      ],
      { detached: true, stdio: ["ignore", log, log], env: { PATH: DEFAULT_PATH } },
    );
    closeSync(log);
    child.unref();
    s.gvproxyChild = child;
    s.gvproxyPid = child.pid ?? 0;
    child.once("error", () => {
      s.gvproxyPid = 0;
    });
    child.once("exit", () => this.helperExited(s, "gvproxy", child.pid ?? 0));
  }

  private spawnVmm(s: SpaceState, configFile: string): void {
    const log = openSync(this.helperLog(s.spec.spaceId, "vmm"), "a");
    const child = spawn(this.launch.binary, [...this.launch.args, configFile], {
      detached: true,
      stdio: ["ignore", log, log],
      env: {
        PATH: DEFAULT_PATH,
        ...this.opts.vmmEnv,
        // The boot token reaches the guest through here alone: not the config file, not the command line.
        TP_VMM_GUEST_TOKEN: s.token,
      },
    });
    closeSync(log);
    child.unref();
    s.vmmChild = child;
    s.vmmPid = child.pid ?? 0;
    child.once("error", (err) => {
      s.abortStart?.(
        new ApiError("unavailable", `${this.helper.name} could not be started: ${err.message}.`),
      );
      s.vmmPid = 0;
    });
    child.once("exit", (code, signal) => this.helperExited(s, "vmm", child.pid ?? 0, code, signal));
  }

  private helperLog(spaceId: string, which: "vmm" | "gvproxy"): string {
    const name = which === "vmm" && this.containers ? "sandbox" : which;
    return join(this.logDir(), `${spaceId}-${name}.log`);
  }

  /** Polls adopted processes, which are not our children and so give no exit event. */
  private watchProcesses(s: SpaceState): void {
    if (s.watch) clearInterval(s.watch);
    s.watch = setInterval(() => {
      if (s.vmmPid && !isOurs(this.procs, s.vmmPid, this.helper.name)) {
        this.helperExited(s, "vmm", s.vmmPid);
      } else if (s.gvproxyPid && !isOurs(this.procs, s.gvproxyPid, GVPROXY_NAME)) {
        this.helperExited(s, "gvproxy", s.gvproxyPid);
      }
    }, this.opts.watchIntervalMs);
    s.watch.unref();
  }

  private helperExited(
    s: SpaceState,
    which: "vmm" | "gvproxy",
    pid: number,
    code: number | null = null,
    signal: NodeJS.Signals | null = null,
  ): void {
    // Ignore a stale event for a process we already replaced or accounted for.
    if ((which === "vmm" ? s.vmmPid : s.gvproxyPid) !== pid) return;
    if (which === "vmm") {
      s.vmmPid = 0;
      s.vmmChild = null;
    } else {
      s.gvproxyPid = 0;
      s.gvproxyChild = null;
    }
    if (s.expectedExit) return;
    s.abortStart?.(
      new ApiError(
        "unavailable",
        `The ${which === "vmm" ? "VM helper" : "network helper"} stopped before the VM connected. See ${this.helperLog(s.spec.spaceId, which)} and ${this.consoleLogPath(s.spec.spaceId)}.`,
      ),
    );
    if (s.status === "starting") return; // startNow's own cleanup handles it
    const what = which === "vmm" ? "The VM" : "The VM's network helper (gvproxy)";
    this.recover(
      s,
      signal
        ? `${what} was killed by ${signal}.`
        : code !== null
          ? `${what} exited with code ${code}.`
          : `${what} stopped.`,
    );
  }

  /**
   * A VM that stopped working without being asked to (space-runtime.md section 3): counted as a crash, ended, and
   * started again, until three crashes in ten minutes mark it `crashed`. A restart that fails counts as one more.
   */
  private recover(s: SpaceState, detail: string): void {
    s.expectedExit = true; // what is left of the VM is ended on purpose below
    this.clearLost(s);
    const now = (this.opts.now ?? Date.now)();
    s.crashes = s.crashes.filter((t) => now - t < this.opts.crashWindowMs);
    s.crashes.push(now);
    const willRestart = s.crashes.length < this.opts.maxCrashes;
    this.emit({
      kind: "crash",
      spaceId: s.spec.spaceId,
      crashesInWindow: s.crashes.length,
      willRestart,
      detail,
    });
    void this.serialize(s, async () => {
      await this.endProcesses(s, 0);
      await this.closeListener(s);
      clearRunState(s.runDir);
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
      if (s.status !== "restarting" || !s.wanted) return;
      try {
        await this.startNow(s);
      } catch (err) {
        const message = (err as Error).message;
        this.log(s.spec.spaceId, `Restarting after a crash failed: ${message}`);
        // startNow left it stopped. Unless someone stopped it meanwhile, that isn't a stop anyone asked for.
        if (s.wanted) this.recover(s, `Restarting the VM failed: ${message}`);
      }
    });
  }

  /** The agent redials by itself; one that stays away means the VM is hung (or its channel is), so it is restarted. */
  private connectionChanged(s: SpaceState, up: boolean): void {
    if (up) {
      if (s.lostTimer) this.log(s.spec.spaceId, "The guest agent reconnected.");
      this.clearLost(s);
      return;
    }
    if (s.status !== "running" || s.expectedExit || !s.wanted || s.lostTimer) return;
    const grace = this.opts.reconnectGraceMs;
    this.log(
      s.spec.spaceId,
      `The guest agent disconnected; waiting ${Math.round(grace / 1000)} seconds for it.`,
    );
    s.lostTimer = setTimeout(() => {
      s.lostTimer = null;
      if (s.status !== "running" || s.expectedExit || !s.wanted || s.client.connected) return;
      this.log(s.spec.spaceId, "The guest agent didn't come back; restarting the VM.");
      this.recover(
        s,
        `The VM's guest agent stopped answering and didn't reconnect within ${Math.round(grace / 1000)} seconds.`,
      );
    }, grace);
    s.lostTimer.unref();
  }

  private clearLost(s: SpaceState): void {
    if (s.lostTimer) clearTimeout(s.lostTimer);
    s.lostTimer = null;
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
    this.clearLost(s);
    if (!s.vmmPid && !s.gvproxyPid) {
      await this.closeListener(s);
      clearRunState(s.runDir);
      this.setStatus(s, finalStatus, reason);
      return;
    }
    this.setStatus(s, "stopping", reason);
    s.expectedExit = true;
    if (s.client.connected) {
      // The agent stops processes with SIGTERM, waits, then SIGKILLs, syncs and powers the VM off.
      await s.client.shutdown(graceSeconds).catch(() => undefined);
    }
    await this.endProcesses(s, graceSeconds + 15);
    await this.closeListener(s);
    clearRunState(s.runDir);
    this.setStatus(s, finalStatus, reason);
  }

  /**
   * Waits up to `waitSeconds` for the VM to power off by itself, then ends whatever is left:
   * SIGTERM, a short wait, SIGKILL.
   */
  private async endProcesses(s: SpaceState, waitSeconds: number): Promise<void> {
    if (s.watch) {
      clearInterval(s.watch);
      s.watch = null;
    }
    const gone = (pid: number, program: string) => pid === 0 || !isOurs(this.procs, pid, program);
    const vmm = s.vmmPid;
    await waitFor(() => gone(vmm, this.helper.name), waitSeconds * 1000, 50);
    for (const [pid, program] of [
      [vmm, this.helper.name],
      [s.gvproxyPid, GVPROXY_NAME],
    ] as const) {
      if (gone(pid, program)) continue;
      this.procs.kill(pid, "SIGTERM");
      // On Linux the pid is turnpanel-sandbox, which gives the VM or container 10 seconds before it kills it.
      // Killing the helper first left what it runs behind, unsupervised (seen 2026-11-12), so wait that out.
      await waitFor(() => gone(pid, program), program === GVPROXY_NAME ? 3_000 : HELPER_STOP_MS, 50);
      if (!gone(pid, program)) {
        this.procs.kill(pid, "SIGKILL");
        if (!(await waitFor(() => gone(pid, program), 3_000, 50)))
          throw new Error(`Process ${pid} is still running.`);
      }
    }
    s.vmmPid = 0;
    s.gvproxyPid = 0;
    s.vmmChild = null;
    s.gvproxyChild = null;
    const paths = socketPaths(s.socketDir);
    for (const p of [paths.netSocket, paths.apiSocket, paths.guestSocket, paths.localNetSocket])
      rmSync(p, { force: true });
  }

  private closeListener(s: SpaceState): Promise<void> {
    const server = s.server;
    s.server = null;
    s.client.disconnect();
    return new Promise<void>((resolve) => {
      if (!server) return resolve();
      server.close(() => resolve());
    });
  }
}

function isHelperCommand(command: string, helper: string): boolean {
  return basename(command) === helper && !command.includes(" -");
}

function socketPaths(dir: string): {
  guestSocket: string;
  netSocket: string;
  apiSocket: string;
  localNetSocket: string;
} {
  return {
    // In a folder of its own: a container sees that folder, so a server that starts again and listens anew reaches
    // the agent (space-runtime.md section 9.2), and it must not see the network sockets beside it.
    guestSocket: join(dir, "g", "g.sock"),
    netSocket: join(dir, "n.sock"),
    apiSocket: join(dir, "a.sock"),
    // A container helper's own end of gvproxy's datagram socket (space-runtime.md section 9.2).
    localNetSocket: join(dir, "c.sock"),
  };
}

/**
 * Turns the service cgroup's controllers off (`turnpanel-sandbox release-cgroups`), for the server's exit. Containers
 * outlive the server (KillMode=process), and while their cgroups hand on controllers systemd can't start the service
 * again ("Device or resource busy"). They keep running; the next server gives them their limits back on taking them
 * over. Synchronous, so it can run in an `exit` handler; a failure is returned, never thrown.
 */
export function releaseCgroups(binary: string): string | undefined {
  try {
    execFileSync(binary, ["release-cgroups"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return undefined;
  } catch (err) {
    return ((err as { stderr?: string }).stderr ?? "").trim() || (err as Error).message;
  }
}

/** turnpanel-sandbox --probe, or undefined when the helper isn't there or doesn't answer. */
export function probeSandbox(binary: string): SandboxProbe | undefined {
  try {
    return JSON.parse(
      execFileSync(binary, ["--probe"], { encoding: "utf8", timeout: 30_000 }),
    ) as SandboxProbe;
  } catch {
    return undefined;
  }
}

/** Polls until `cond` is true or the time is up. Returns whether it became true. */
async function waitFor(cond: () => boolean, ms: number, everyMs: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return true;
}

/**
 * Makes the sparse data disk, or grows it when the quota was raised (the guest grows the file system
 * at boot). The quota is the file's size, so it cannot be lowered below what the guest may have
 * already written (space-runtime.md section 4).
 */
export function growDataDisk(path: string, diskGiB: number): void {
  const want = diskGiB * 2 ** 30;
  let have = -1;
  try {
    have = statSync(path).size;
  } catch {
    // Not there yet.
  }
  if (have > want) {
    throw new ApiError(
      "invalid_input",
      `The data disk is already ${Math.round(have / 2 ** 30)} GiB, so the quota cannot be lowered to ${diskGiB} GiB. Pick the current size or more.`,
    );
  }
  if (have === want) return;
  const fd = openSync(path, have < 0 ? "wx" : "r+", 0o600);
  try {
    ftruncateSync(fd, want);
  } finally {
    closeSync(fd);
  }
}

/** The host port behind `turnpanel.internal`, chosen once and kept in the run folder. */
async function internalPortFor(runDir: string): Promise<number> {
  const file = join(runDir, "internal-port");
  try {
    const n = Number(readFileSync(file, "utf8").trim());
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  } catch {
    // Not chosen yet.
  }
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      probe.close(() => resolve(typeof addr === "object" && addr ? addr.port : 0));
    });
  });
  writeFileSync(file, `${port}\n`);
  return port;
}

/** Container mounts live in a private namespace. Refuse any mount the host still sees in the tree. */
async function assertUnmounted(dir: string): Promise<void> {
  if (process.platform !== "linux") return;
  const root = await realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!root) return;
  for (const entry of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
    const path = entry
      .split(" ")[4]
      ?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
    if (path === root || path?.startsWith(`${root}/`)) {
      throw Object.assign(new Error(`A filesystem is still mounted at ${path}.`), { code: "EBUSY", path });
    }
  }
}
