import type { MachineSpecs, NetworkPolicy, SpaceVmStatus } from "@turnpanel/api";

export type Unsubscribe = () => void;

/** space-runtime.md section 6. */
export interface RuntimeCapabilities {
  vms: boolean;
  reason?:
    | "intel_mac"
    | "no_kvm"
    | "virtual_machine"
    | "kvm_permission"
    | "windows"
    | "hypervisor_entitlement_missing"
    | "vmm_missing";
  maxVcpus: number;
  memoryMiB: number;
  /** Whether a VM can be given this node's GPU: libkrun was built with its virtio-gpu device (space-runtime.md section 4). */
  gpu: boolean;
  /** Whether this node can run container spaces (space-runtime.md section 9); absent means it can't. */
  containers?: boolean;
  /** Why it can't, when it can't. */
  containerReason?: ContainerReason;
  /** Whether a container gets cgroup limits here (the service's cgroup is delegated to it). */
  containerLimits?: boolean;
}

/** space-runtime.md section 9.5. */
export type ContainerReason =
  | "not_linux"
  | "helper_missing"
  | "no_user_namespaces"
  | "no_subids"
  | "no_newuidmap"
  | "debugfs_missing"
  | "no_tun";

/**
 * The image name a space gets while its node has no base image yet. Runtimes that boot no image (HostProcessRuntime)
 * run anyway; LibkrunRuntime refuses the start and says how to get one. Older servers recorded it as a space's version.
 */
export const NO_BASE_IMAGE = "dev";

export interface SpaceSpec {
  spaceId: string;
  vcpus: number;
  memoryMiB: number;
  /** False leaves a container's CPU and memory uncapped: it may use all of the node's (space-runtime.md section 4). */
  capped?: boolean;
  /** Data disk quota. */
  diskGiB: number;
  imageVersion: string;
  /** Granted host folders, mounted at /mnt/<mountName> (space-runtime.md section 5). */
  folders: { hostPath: string; mountName: string; readOnly: boolean }[];
  network: NetworkPolicy;
  /** Give the VM the node's GPU, when the node can (space-runtime.md section 4). */
  gpu?: boolean;
  /**
   * Host folder behind /space. The LibkrunRuntime derives it from
   * `<data>/spaces/<spaceId>/folder/` itself; this field lets a runtime that
   * has no data folder (HostProcessRuntime) be pointed at one.
   */
  folder?: string;
  /** Which runtime runs it (space-runtime.md section 9); `vm` when absent. */
  sandbox?: "vm" | "container";
}

/**
 * Why a space restarts. The first four are planned and announced to the
 * space's people (space-runtime.md section 3); `crash` is the unplanned one.
 */
export type RestartReason =
  | "resources"
  | "folders"
  | "image_update"
  | "node_shutdown"
  | "requested"
  | "crash";

/** The host's view of a VM's cost (space-runtime.md section 1). */
export interface VmMetrics {
  rssBytes: number;
  cpuSeconds: number;
  diskBytes: number;
}

export type RuntimeEvent =
  | {
      kind: "status";
      spaceId: string;
      status: SpaceVmStatus;
      previous: SpaceVmStatus;
      reason?: RestartReason;
    }
  | { kind: "crash"; spaceId: string; crashesInWindow: number; willRestart: boolean; detail: string }
  | { kind: "oom"; spaceId: string; processName: string };

export type RuntimeEventKind = RuntimeEvent["kind"];

export interface SpaceRuntime {
  /** Can this node run VMs, and why not. */
  capabilities(): RuntimeCapabilities;
  /** Create disks and config if missing. Safe to call again with a changed spec. */
  ensure(space: SpaceSpec): Promise<void>;
  start(spaceId: string): Promise<void>;
  stop(spaceId: string, opts: { graceSeconds: number; sandbox?: SpaceSpec["sandbox"] }): Promise<void>;
  restart(spaceId: string, reason: RestartReason): Promise<void>;
  status(spaceId: string): SpaceVmStatus;
  /** The loopback address the server serves its internal listener on for a space (api.md section 2). VM runtimes only. */
  internalListener?(spaceId: string): { host: "127.0.0.1"; port: number; guestUrl: string };
  /** The gvproxy services socket of a running space, for forwarding ports. VM runtimes only. */
  apiSocket?(spaceId: string): string | undefined;
  /** Lets go of every VM without stopping it, for a server that is shutting down (space-runtime.md section 3). VM runtimes only. */
  detach?(): Promise<void>;
  /** The authenticated channel to the space's guest agent. Stable across reconnects. */
  agent(spaceId: string): GuestAgentClient;
  metrics(spaceId: string): VmMetrics;
  destroy(spaceId: string, opts: { keepData: boolean; sandbox?: SpaceSpec["sandbox"] }): Promise<void>;
  /** Removes sandbox data after teardown. The space scope includes guest-owned files in the shared space folder. */
  removeData?(spaceId: string, sandbox: SpaceSpec["sandbox"], scope?: "space"): Promise<void>;
  on<K extends RuntimeEventKind>(
    event: K,
    handler: (e: Extract<RuntimeEvent, { kind: K }>) => void,
  ): Unsubscribe;
}

// ---------------------------------------------------------------------------
// The guest agent client (guest-agent.md section 3)
// ---------------------------------------------------------------------------

export interface GuestHello {
  agentVersion: string;
  protocol: number;
  imageVersion: string;
  mode: "vm" | "container" | "host";
  capabilities: string[];
}

export interface GuestStatus {
  specs?: MachineSpecs;
  workDisk?: { used: number; total: number };
  cpu: { cores: number; percent: number };
  memory: { used: number; total: number };
  disk: { used: number; total: number };
  uptime: number;
  load: [number, number, number];
  /** Processes the kernel killed for want of memory since the guest started; absent from an older guest agent. */
  oomKills?: number;
}

export interface GuestPort {
  port: number;
  proto: "tcp";
  user: string;
  processName: string;
  /** A process holding the socket, when the agent could see it. */
  pid?: number;
  /** The job whose process tree opened it (guest-agent.md section 3). */
  jobId?: string;
}

export interface ProcessInfo {
  procId: string;
  /** stdout (or the terminal, for a pty process). */
  stream: number;
  /** stderr; absent for a pty process, which has one stream. */
  stderrStream?: number;
  user: string;
  jobId?: string;
  label?: string;
  pid: number;
  pty: boolean;
  startedAt: string;
  /** The newest stdout seq the agent has produced. */
  lastSeq: number;
  lastStderrSeq: number;
  exited: boolean;
  code: number | null;
  signal: string | null;
}

export interface ProcessExit {
  code: number | null;
  signal: string | null;
}

/** A range of output the agent had to drop because it was not acked in time. */
export interface LostRange {
  fromSeq: number;
  toSeq: number;
}

/**
 * A process's output. Iterating takes chunks in order and acks each chunk to
 * the agent when the consumer asks for the next one, so a chunk the consumer
 * is still handling is never acked early. The iteration ends when the process
 * has exited and all its output was taken. A dropped connection only pauses it:
 * the client reattaches the process when the agent redials and the iteration
 * continues without a gap. It throws ApiError("space_offline") only when the
 * process is gone (the VM restarted under it) or the agent doesn't come back
 * in time. One consumer per output.
 */
export interface ProcessOutput extends AsyncIterable<Uint8Array> {
  readonly procId: string;
  readonly stream: number;
  /** Highest seq the consumer has taken (and the agent was told about). */
  readonly lastAckedSeq: number;
  /** Ranges reported lost by the agent (guest-agent.md section 5): record an `output_lost` notice. */
  readonly lost: readonly LostRange[];
}

export interface GuestProcess {
  procId: string;
  stream: number;
  pid: number;
  /** stdout, or the terminal for a pty process. Harness adapters read JSON lines from here. */
  output: ProcessOutput;
  /** stderr, kept apart from stdout, buffered and reattachable the same way. `null` for a pty process. */
  errors: ProcessOutput | null;
  /** Resolves when the agent reports the exit; `null` if the connection was lost first. Never rejects. */
  exited: Promise<ProcessExit | null>;
}

export interface StartProcessOptions {
  user: string;
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  pty?: { cols: number; rows: number };
  jobId?: string;
  label?: string;
  /** End what is left of the process group when the leader exits (capability `proc.killGroup`). */
  killGroupOnExit?: boolean;
}

export interface GuestFileEntry {
  name: string;
  size: number;
  mode: number;
  isDir: boolean;
  isSymlink: boolean;
  modifiedAt: string;
}

export type GuestEvent =
  | { event: "proc.exit"; data: { procId: string } & ProcessExit }
  | { event: "proc.lost"; data: { procId: string; stream: number } & LostRange }
  | { event: "ports.changed"; data: { ports: GuestPort[] } }
  | { event: "system.metrics"; data: GuestStatus }
  | { event: string; data: unknown };

/**
 * A raw data stream with the agent (the browser's DevTools pipe and its video), outside the process
 * model: no replay and no acks, because a lost connection ends the session it belongs to.
 */
export interface GuestDataStream {
  readonly id: number;
  /** Bytes the agent sent, in order. */
  onData(handler: (bytes: Uint8Array) => void): Unsubscribe;
  /** The connection ended, or the stream was released. */
  onClose(handler: () => void): Unsubscribe;
  /** Sends bytes to the agent on this stream. Ignored once the stream is closed. */
  write(bytes: Uint8Array): void;
  /** Stops listening. The agent side ends separately (browser.stop). */
  release(): void;
}

/** What `browser.video` can change (guest-agent.md section 3). */
export interface BrowserVideoParams {
  on: boolean;
  /** kbit/s */
  bitrate?: number;
  fps?: number;
  keyframe?: boolean;
  /** Crop to the top left corner of the display. */
  width?: number;
  height?: number;
}

/**
 * One of TurnPanel's own harness install recipes, run as root by the guest agent (guest-agent.md section 3). The
 * agent checks each field against a strict shape and builds the command itself; callers can't name one.
 */
export interface HarnessInstallRecipe {
  id: string;
  kind: "npm" | "vendor_script" | "remove";
  package?: string;
  version?: string;
  url?: string;
}

export interface GuestPackOptions {
  root: string;
  /** Patterns relative to the folder, matched per segment; a leading `**` segment matches at any depth, a trailing slash only folders. */
  exclude: string[];
  /** Leave out folders that can be rebuilt (space-migration.md section 1.3). */
  leaveOutRebuildable: boolean;
}

export interface PackageRequest {
  action: "inspect" | "sync" | "search";
  packages?: string[];
  query?: string;
  offline: boolean;
}
export interface PackageState {
  installed: Record<string, string>;
  applied: string[];
  matches?: string[];
}
export interface GuestAgentClient {
  importProfile?(user: string): Promise<"missing" | "existing" | "claimed" | "imported">;
  packages?(request: PackageRequest): Promise<PackageState>;
  readonly connected: boolean;
  /** Fires on every connect and disconnect. Reattach processes after `true`. */
  onConnection(handler: (connected: boolean) => void): Unsubscribe;
  onEvent(handler: (e: GuestEvent) => void): Unsubscribe;

  hello(): Promise<GuestHello>;
  status(): Promise<GuestStatus>;
  shutdown(graceSeconds: number): Promise<void>;
  clock(now: Date): Promise<{ applied: boolean }>;

  ensureUser(input: { user: string; uid: number; displayName: string }): Promise<void>;
  removeUser(input: { user: string; keepHome: boolean }): Promise<void>;

  startProcess(options: StartProcessOptions): Promise<GuestProcess>;
  /**
   * Resume a process's output after the last seq the consumer took on each
   * stream (0 for everything that is buffered): `output.lastAckedSeq` and
   * `errors?.lastAckedSeq`.
   */
  attach(procId: string, afterSeq: number, afterStderrSeq?: number): Promise<GuestProcess>;
  listProcesses(): Promise<ProcessInfo[]>;
  input(procId: string, data: Uint8Array | string, opts?: { eof?: boolean }): Promise<void>;
  resize(procId: string, cols: number, rows: number): Promise<void>;
  signal(procId: string, signal: string): Promise<void>;

  fs: {
    free?(user: string, path: string): Promise<number>;
    publish?(user: string, from: string, to: string, exclusive: boolean): Promise<void>;
    list(user: string, path: string): Promise<GuestFileEntry[]>;
    stat(user: string, path: string, follow?: boolean): Promise<GuestFileEntry>;
    /** One call, at most 512 KiB. */
    read(
      user: string,
      path: string,
      opts?: { offset?: number; length?: number },
    ): Promise<{ bytes: Uint8Array; eof: boolean }>;
    readFile(user: string, path: string, opts?: { maxBytes?: number }): Promise<Uint8Array>;
    /** Replaces the file; larger contents are sent in several calls. */
    write(
      user: string,
      path: string,
      bytes: Uint8Array,
      opts?: { mode?: number; makeDirs?: boolean; exclusive?: boolean; offset?: number },
    ): Promise<void>;
    delete(user: string, path: string, opts?: { recursive?: boolean }): Promise<void>;
    mkdir(user: string, path: string): Promise<void>;
    copy(user: string, from: string, to: string): Promise<void>;
    rename(user: string, from: string, to: string): Promise<void>;
    writeSecret(input: {
      user: string;
      path: string;
      bytes: Uint8Array;
      mode?: number;
      removeWith: { jobId: string };
    }): Promise<void>;
  };

  /**
   * Folders as a tar, read and written as root so every member's files come along (fs.pack and fs.unpack,
   * guest-agent.md section 3). Space migration copies `/work`, `/space` and homes with them.
   */
  pack: {
    measure(
      opts: GuestPackOptions,
    ): Promise<{ files: number; bytes: number; rebuildableBytes: number; links: number }>;
    /** The tar, in pieces of at most 512 KiB. Stopping early cancels it in the guest. */
    read(opts: GuestPackOptions, signal?: AbortSignal): AsyncIterable<Uint8Array>;
    /** Unpacks a tar into `root`, giving each file to the user its owner names (root when none). */
    write(
      root: string,
      pieces: AsyncIterable<Uint8Array>,
      signal?: AbortSignal,
      onProgress?: (count: number) => void,
    ): Promise<{ files: number; dirs: number; links: number }>;
  };

  /**
   * Root's own file operations, for a restore that puts back any member's files and those directly in `/data`
   * (fs.exists, fs.move and fs.remove, guest-agent.md section 3; backups.md section 7.2). Paths are absolute and clean,
   * under `/data`, `/work`, `/space` or `/home`, and never pass through a symbolic link; only `exists` may name one of
   * those folders itself. Agents whose `hello` lacks the `fs.move` capability answer `not_implemented`.
   */
  rootFs: {
    /** Whether something is at `path`, a dangling link included. */
    exists(path: string): Promise<boolean>;
    /** A rename, making `to`'s missing folders first; owners and modes stay. Refuses (`invalid_input`) when `to` exists. */
    move(from: string, to: string): Promise<void>;
    /** Removes `path` and all it holds; a link is removed, not followed, and nothing there is fine. */
    remove(path: string): Promise<void>;
  };

  browser: {
    /** Starts the space's browser (or attaches to the running one). `proxy` is the egress proxy, host:port. */
    start(opts?: { proxy?: string }): Promise<{ cdp: GuestDataStream; width: number; height: number }>;
    stop(): Promise<void>;
    /**
     * Turns the video on or off and adjusts it. The stream carries one chunk per frame: a flag byte
     * (bit 0 set on a keyframe), the capture time in ms as a uint64, then an H.264 access unit.
     */
    video(params: BrowserVideoParams): Promise<GuestDataStream | null>;
  };

  /**
   * Holding a VM's file system still for a backup (guest-agent.md section 3; backups.md section 6, step 3): `sync`
   * flushes every file system; `freeze` syncs and freezes the one at `path` (`/data`) until `thaw`, or until the
   * agent's watchdog thaws it after `seconds`. Agents whose `hello` lacks the `fs.freeze` capability answer
   * `not_implemented` (containers and the host share the host's file systems and never freeze).
   */
  sync?(): Promise<void>;
  freeze?(input: { path: string; seconds: number }): Promise<{ frozen: boolean; until: string }>;
  thaw?(path: string): Promise<void>;

  listPorts(): Promise<GuestPort[]>;
  /** A bounded TCP probe of the guest interface reached by gvproxy, not the relay listener. */
  probePort?(port: number): Promise<boolean>;
  /** Installs the packages; the package manager's output is the process's output. */
  applyEnvironment(packages: string[]): Promise<GuestProcess>;
  /** Runs one harness install recipe as root into /opt/harnesses (VM only); the installer's output is the process's output. */
  installHarness(recipe: HarnessInstallRecipe): Promise<GuestProcess>;
}
