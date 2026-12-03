import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ApiError } from "@turnpanel/api";
import type { FrameCodec } from "@turnpanel/api/browser-live";
import type { GuestAgentClient, GuestDataStream, Unsubscribe } from "../runtime/types.js";
import { type CdpTransport, frameCdp, NulFramer } from "./cdp.js";

/** One encoded picture of the display or the page, before it gets a seq. */
export interface RawFrame {
  codec: FrameCodec;
  keyframe: boolean;
  captureTime: number;
  width: number;
  height: number;
  payload: Uint8Array;
}

/** What the live view asks of the encoder (guest-agent.md section 3). */
export interface VideoRequest {
  on: boolean;
  bitrate?: number;
  fps?: number;
  keyframe?: boolean;
  width?: number;
  height?: number;
}

/**
 * Where the space's browser runs: inside the space's VM (driven through the guest agent) or on the
 * host (the Super Space). The service above it is the same for both.
 */
export interface BrowserBackend {
  readonly kind: "vm" | "host";
  /** Starts the browser, or attaches to the one that is running, and opens the DevTools connection. */
  start(): Promise<{ transport: CdpTransport; width: number; height: number }>;
  stop(): Promise<void>;
  /** Releases a VM connection while its browser keeps running. */
  detach?(): void;
  /** Called when the browser process ends by itself. */
  onExit(handler: () => void): Unsubscribe;
  /** Progress of getting the browser before it starts (a download on the host), in words for the live view. */
  onProgress?(handler: (note: string) => void): Unsubscribe;
  /** What the browser printed last, for the reason of a crash (the host's Chromium). */
  readonly output?: string;
  /**
   * The display's encoder, for backends that have one (the VM). Without it the service uses CDP
   * screencast, which is what the Super Space does.
   */
  video?: {
    request(req: VideoRequest): Promise<void>;
    onFrame(handler: (frame: RawFrame) => void): Unsubscribe;
  };
  /** Where this job's downloads go, as the browser's own filesystem sees it (browser.md section 4). */
  downloadDir(jobKey: string): string;
}

// ---------------------------------------------------------------------------
// The VM
// ---------------------------------------------------------------------------

function streamTransport(stream: GuestDataStream): CdpTransport {
  const framer = new NulFramer();
  let onMessage: (m: string) => void = () => undefined;
  let onClose: () => void = () => undefined;
  stream.onData((bytes) => {
    for (const m of framer.push(bytes)) onMessage(m);
  });
  stream.onClose(() => onClose());
  return {
    send: (message) => stream.write(frameCdp(message)),
    onMessage: (h) => {
      onMessage = h;
    },
    onClose: (h) => {
      onClose = h;
    },
    close: () => stream.release(),
  };
}

export interface GuestBackendOptions {
  /** The egress proxy's host:port, once there is one (vm-networking.md section 3). */
  proxy?: () => string | undefined;
}

export class GuestBrowserBackend implements BrowserBackend {
  readonly kind = "vm" as const;
  private frameHandlers = new Set<(f: RawFrame) => void>();
  private exitHandlers = new Set<() => void>();
  private videoStream: GuestDataStream | null = null;
  private videoOff: Unsubscribe | null = null;
  private size = { width: 1280, height: 800 };
  private videoSize = { width: 1280, height: 800 };
  private offEvents: Unsubscribe | null = null;
  private cdpStream: GuestDataStream | null = null;

  constructor(
    private readonly agent: () => GuestAgentClient,
    private readonly options: GuestBackendOptions = {},
  ) {}

  async start() {
    const agent = this.agent();
    this.offEvents?.();
    const exited = new Set<number>();
    this.offEvents = agent.onEvent((e) => {
      if (e.event === "browser.exited") {
        const id = (e.data as { cdpStream: number }).cdpStream;
        exited.add(id);
        if (id === this.cdpStream?.id) {
          this.cdpStream.release();
          for (const h of [...this.exitHandlers]) h();
        }
      }
      if (e.event === "browser.video") {
        const d = e.data as { width: number; height: number };
        this.videoSize = { width: d.width, height: d.height };
      }
    });
    const proxy = this.options.proxy?.();
    const started = await agent.browser.start(proxy ? { proxy } : {});
    this.cdpStream = started.cdp;
    if (exited.has(started.cdp.id)) started.cdp.release();
    this.size = { width: started.width, height: started.height };
    return { transport: streamTransport(started.cdp), ...this.size };
  }

  detach() {
    this.releaseVideo();
    this.offEvents?.();
    this.offEvents = null;
    this.cdpStream?.release();
    this.cdpStream = null;
  }

  async stop() {
    this.detach();
    try {
      await this.agent().browser.stop();
    } catch {
      // The space may be gone already; the browser went with it.
    }
  }

  onExit(handler: () => void) {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  readonly video = {
    request: async (req: VideoRequest) => {
      const stream = await this.agent().browser.video({
        on: req.on,
        ...(req.bitrate ? { bitrate: req.bitrate } : {}),
        ...(req.fps ? { fps: req.fps } : {}),
        ...(req.keyframe ? { keyframe: true } : {}),
        ...(req.width ? { width: req.width } : {}),
        ...(req.height ? { height: req.height } : {}),
      });
      if (!req.on || !stream) {
        this.releaseVideo();
        return;
      }
      if (this.videoStream !== stream) {
        this.releaseVideo();
        this.videoStream = stream;
        this.videoOff = stream.onData((bytes) => this.handleChunk(bytes));
      }
    },
    onFrame: (handler: (f: RawFrame) => void) => {
      this.frameHandlers.add(handler);
      return () => this.frameHandlers.delete(handler);
    },
  };

  /** One chunk is one frame: a flag byte, the capture time as a uint64, then the Annex B access unit. */
  private handleChunk(bytes: Uint8Array): void {
    if (bytes.length <= 9) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frame: RawFrame = {
      codec: "h264",
      keyframe: ((bytes[0] as number) & 1) === 1,
      captureTime: Number(view.getBigUint64(1)),
      ...this.videoSize,
      payload: bytes.subarray(9),
    };
    for (const h of [...this.frameHandlers]) h(frame);
  }

  private releaseVideo(): void {
    this.videoOff?.();
    this.videoOff = null;
    this.videoStream = null;
  }

  downloadDir(jobKey: string): string {
    return `/work/downloads/${jobKey}`;
  }
}

// ---------------------------------------------------------------------------
// Spaces on the host (Computer and local spaces): Chromium on the host
// ---------------------------------------------------------------------------

export interface HostChromiumOptions {
  /**
   * The program: a path, or a function that finds it (HostChromium, which may download TurnPanel's own and reports
   * its progress). Chrome for Testing, Chromium, Chrome or Edge (browser.md section 1).
   */
  executable: string | ((progress: (note: string) => void) => Promise<string>);
  /** The profile: the space's own, never anyone's everyday browser profile (browser.md section 2). */
  userDataDir: string;
  /** Downloads of each job land under here. */
  downloadRoot: string;
  /**
   * Chromium's own sandbox. `auto` (the default) keeps it on unless this computer can't give it what it needs
   * (linuxSandboxProblem), and turns it off when Chromium exits saying it has no usable sandbox.
   */
  noSandbox?: boolean | "auto";
  /** Show a window. The default is headless, so the server needs no display. */
  headed?: boolean;
  extraArgs?: string[];
  /** Where Chromium's own output of the latest launch is kept, for whoever has to find out why it failed. */
  logFile?: string;
  /** How long Chromium has to answer on its DevTools pipe after it starts. */
  readyTimeoutMs?: number;
  /** Why the sandbox can't work here (linuxSandboxProblem on Linux, nothing elsewhere); tests give their own. */
  sandboxCheck?(): string | null;
  log?(message: string): void;
}

function pipeTransport(child: ChildProcess): CdpTransport {
  // Chromium reads requests on fd 3 and writes replies on fd 4.
  const toBrowser = child.stdio[3];
  const fromBrowser = child.stdio[4];
  if (!toBrowser || !fromBrowser || !("write" in toBrowser) || !("on" in fromBrowser))
    throw new Error("Chromium was started without its DevTools pipes.");
  const framer = new NulFramer();
  let onMessage: (m: string) => void = () => undefined;
  let onClose: () => void = () => undefined;
  fromBrowser.on("data", (chunk: Buffer) => {
    for (const m of framer.push(chunk)) onMessage(m);
  });
  const closed = () => onClose();
  fromBrowser.on("close", closed);
  child.on("exit", closed);
  toBrowser.on("error", () => undefined);
  return {
    send: (message) => {
      toBrowser.write(frameCdp(message));
    },
    onMessage: (h) => {
      onMessage = h;
    },
    onClose: (h) => {
      onClose = h;
    },
    close: () => {
      toBrowser.end();
    },
  };
}

/** The DevTools request a launch sends to know Chromium is ready; far above any id CdpClient will reach. */
const READY_PROBE_ID = 2_000_000_000;

let sandboxVerdict: string | null | undefined;
/** Programs whose sandboxed start has survived its first moments on this server. */
const sandboxWorks = new Set<string>();
const SANDBOX_SETTLE_MS = 2000;

/**
 * Why Chromium's own sandbox can't work on this Linux computer, or null when it can. Chromium refuses its sandbox
 * as root, and it needs unprivileged user namespaces, which a container's seccomp filter, Ubuntu's AppArmor
 * restriction (23.10 and later) or a sysctl can withhold; without them it either exits ("No usable sandbox") or
 * starts with pages that never render. Asked once per server; the answer is the same for every launch.
 */
export function linuxSandboxProblem(
  probe: {
    uid?: number;
    read?: (path: string) => string | undefined;
    canUnshare?: () => boolean | undefined;
  } = {},
): string | null {
  const live = Object.keys(probe).length === 0;
  if (live && sandboxVerdict !== undefined) return sandboxVerdict;
  const read =
    probe.read ??
    ((path: string) => {
      try {
        return readFileSync(path, "utf8").trim();
      } catch {
        return undefined;
      }
    });
  const uid = probe.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
  const canUnshare =
    probe.canUnshare ??
    (() => {
      const r = spawnSync("unshare", ["--user", "--map-root-user", "true"], {
        timeout: 3000,
        stdio: "ignore",
      });
      return r.error ? undefined : r.status === 0;
    });
  let verdict: string | null = null;
  if (uid === 0) verdict = "TurnPanel runs as root, where Chromium refuses its own sandbox";
  else if (read("/proc/sys/kernel/unprivileged_userns_clone") === "0")
    verdict =
      "this computer turns off the user namespaces Chromium's sandbox needs (kernel.unprivileged_userns_clone)";
  else if (read("/proc/sys/user/max_user_namespaces") === "0")
    verdict =
      "this computer turns off the user namespaces Chromium's sandbox needs (user.max_user_namespaces)";
  else if (read("/proc/sys/kernel/apparmor_restrict_unprivileged_userns") === "1")
    verdict = "AppArmor keeps programs from making the user namespaces Chromium's sandbox needs";
  else if (canUnshare() === false)
    verdict =
      "this computer (or the container TurnPanel runs in) refuses the user namespaces Chromium's sandbox needs";
  if (live) sandboxVerdict = verdict;
  return verdict;
}

/** Whether `/dev/shm` is too small for Chromium's shared memory (Docker gives a container 64 MiB). */
function smallSharedMemory(): boolean {
  try {
    const s = statfsSync("/dev/shm");
    return s.blocks * s.bsize < 512 * 1024 * 1024;
  } catch {
    return false;
  }
}

// The last: a kernel that answers some calls differently (gVisor, some container runtimes) trips the seccomp
// filter of Chromium's sandboxed GPU or renderer process, which then crashes the whole browser a moment after start.
const SANDBOX_FAILURE =
  /No usable sandbox|Running as root without --no-sandbox|setuid sandbox|zygote_host_impl_linux|Failed to move to new namespace|credentials\.cc|seccomp-bpf failure/i;

/** The last lines of Chromium's output that say something, for an error message. */
function tail(stderr: string, lines = 3): string {
  return stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\s*$/.test(l))
    .slice(-lines)
    .join(" / ")
    .slice(0, 600);
}

/**
 * Why a Chromium launch failed, in words that say what to do (browser.md section 1, "When it can't start"). From
 * the spawn error, how it exited and what it printed.
 */
export function explainChromiumFailure(o: {
  executable: string;
  platform: NodeJS.Platform;
  stderr: string;
  code?: number | null;
  signal?: NodeJS.Signals | null;
  spawnError?: NodeJS.ErrnoException;
  timedOut?: boolean;
}): string {
  const { executable, platform, stderr } = o;
  const err = o.spawnError;
  if (err?.code === "ENOENT")
    return `Chromium isn't at ${executable} any more. Try again to find or download it.`;
  if (err && (err.code === "EACCES" || err.code === "EPERM" || err.code === "UNKNOWN")) {
    if (platform === "win32")
      return `Windows wouldn't run ${executable} (${err.code}): Microsoft Defender or SmartScreen may have blocked it. Allow it in Windows Security, then try again.`;
    if (platform === "darwin")
      return `macOS wouldn't run ${executable} (${err.code}). Allow it in System Settings > Privacy & Security, or remove it so TurnPanel downloads its own, then try again.`;
    return `${executable} can't be run by the user TurnPanel runs as (${err.code}). Make it executable for that user, then try again.`;
  }
  if (err) return `Chromium couldn't be started: ${err.message}.`;
  const lib = /error while loading shared libraries: ([^:\s]+)/.exec(stderr)?.[1];
  if (lib)
    return `Chromium needs the system library ${lib}, which this computer doesn't have. Install Chromium's libraries (on Debian or Ubuntu, \`apt install chromium\` brings them all), then try again.`;
  if (SANDBOX_FAILURE.test(stderr))
    return `Chromium's sandbox can't run on this computer (${tail(stderr, 1)}). Set the browser to run without it, or allow unprivileged user namespaces, then try again.`;
  if (/ProcessSingleton|profile appears to be in use|SingletonLock/i.test(stderr))
    return "Another Chromium is still using this space's browser profile. Restart the browser, or end the leftover Chromium, then try again.";
  if (/Missing X server|cannot open display/i.test(stderr))
    return "Chromium tried to open a window but there is no display. Run it headless (the default), then try again.";
  if (platform === "darwin" && o.signal === "SIGKILL")
    return `macOS stopped ${executable} as it started, which Gatekeeper does to a damaged or unapproved app. Remove it so TurnPanel downloads it again, or allow it in System Settings > Privacy & Security, then try again.`;
  const said = tail(stderr);
  if (o.timedOut)
    return `Chromium started but didn't answer on its DevTools pipe${said ? ` (${said})` : ""}. A browser that wraps another one (such as Ubuntu's snap Chromium) can do this; set super_space_browser to a real Chromium, or unset it so TurnPanel downloads its own, then try again.`;
  const how = o.signal ? `was stopped by ${o.signal}` : `exited with code ${o.code}`;
  return `Chromium ${how} before it was ready${said ? `: ${said}` : ""}. Try again, or restart the browser.`;
}

export class HostChromiumBackend implements BrowserBackend {
  readonly kind = "host" as const;
  private child: ChildProcess | null = null;
  private exitHandlers = new Set<() => void>();
  private progressHandlers = new Set<(note: string) => void>();
  /** Set once Chromium exited for want of a sandbox: later launches go without it straight away. */
  private sandboxRefused: string | null = null;
  private stderr = "";

  constructor(private readonly options: HostChromiumOptions) {}

  onProgress(handler: (note: string) => void) {
    this.progressHandlers.add(handler);
    return () => this.progressHandlers.delete(handler);
  }

  /** What Chromium printed most recently, for a crash after start. */
  get output(): string {
    return tail(this.stderr);
  }

  private async resolveExecutable(): Promise<string> {
    const e = this.options.executable;
    if (typeof e === "string") return e;
    return e((note) => {
      for (const h of [...this.progressHandlers]) h(note);
    });
  }

  /** Whether to run without Chromium's sandbox, and why. */
  private sandboxOff(): string | null {
    const o = this.options.noSandbox ?? "auto";
    if (o === true) return "asked for";
    if (o === false) return null;
    if (this.sandboxRefused) return this.sandboxRefused;
    if (this.options.sandboxCheck) return this.options.sandboxCheck();
    return process.platform === "linux" ? linuxSandboxProblem() : null;
  }

  async start() {
    if (this.child && this.child.exitCode === null) throw new Error("The browser is already running.");
    const executable = await this.resolveExecutable();
    if (!existsSync(executable)) {
      throw new ApiError(
        "unavailable",
        `Chromium was not found at ${executable}. Set super_space_browser to a Chrome for Testing or Chromium install, or unset it so TurnPanel downloads its own.`,
      );
    }
    const sandboxed = !this.sandboxOff();
    try {
      return await this.launch(executable);
    } catch (err) {
      // Chromium said it has no usable sandbox: once more without it, and from now on.
      this.noteSandboxFailure();
      if (sandboxed && this.sandboxOff()) return await this.launch(executable);
      throw err;
    }
  }

  /**
   * Whether the launch that just ended failed for want of a sandbox. If so, later launches go without it (on
   * Linux, with the sandbox left to `auto`): the browser of a host space is then as contained as any other
   * program the person runs.
   */
  private noteSandboxFailure(): boolean {
    if (
      process.platform !== "linux" ||
      (this.options.noSandbox ?? "auto") !== "auto" ||
      this.sandboxOff() ||
      !SANDBOX_FAILURE.test(this.stderr)
    )
      return false;
    const said =
      this.stderr
        .split(/\r?\n/)
        .find((l) => SANDBOX_FAILURE.test(l))
        ?.trim() ?? "";
    this.sandboxRefused = `Chromium's sandbox failed on this computer (${said.slice(0, 200)})`;
    this.options.log?.(`${this.sandboxRefused}; starting it without one from now on.`);
    return true;
  }

  private async launch(executable: string) {
    const { userDataDir } = this.options;
    mkdirSync(userDataDir, { recursive: true });
    // Merge into the existing profile: sign-ins and site storage must survive restarts.
    const profile = join(userDataDir, "Default");
    mkdirSync(profile, { recursive: true });
    const preferences = join(profile, "Preferences");
    const prefs = readPreferences(preferences);
    Object.assign(prefs, {
      credentials_enable_service: false,
      profile: {
        ...prefs.profile,
        password_manager_enabled: false,
        default_content_setting_values: {
          ...prefs.profile?.default_content_setting_values,
          notifications: 2,
          geolocation: 2,
          media_stream_mic: 2,
          media_stream_camera: 2,
        },
      },
      autofill: { ...prefs.autofill, profile_enabled: false, credit_card_enabled: false },
      translate: { ...prefs.translate, enabled: false },
      session: { ...prefs.session, restore_on_startup: 5 },
    });
    writeFileSync(preferences, JSON.stringify(prefs));
    const sandboxOff = this.sandboxOff();
    if (sandboxOff && this.options.noSandbox !== true)
      this.options.log?.(`Starting Chromium without its own sandbox: ${sandboxOff}.`);
    const args = [
      "--remote-debugging-pipe",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-features=Translate,MediaRouter,AutofillServerCommunication,AutofillEnableAccountWalletStorage,PasswordManagerOnboarding,PasswordLeakDetection,DownloadBubble,DownloadBubbleV2,SigninPromo",
      "--disable-save-password-bubble",
      "--disable-session-crashed-bubble",
      "--disable-popup-blocking",
      "--disable-notifications",
      "--deny-permission-prompts",
      "--disable-infobars",
      "--password-store=basic",
      "--use-mock-keychain",
      "--window-size=1280,800",
      // chrome-headless-shell is headless by itself and does not take the flag.
      ...(this.options.headed || /headless-shell/.test(executable) ? [] : ["--headless=new"]),
      ...(sandboxOff ? ["--no-sandbox"] : []),
      // Docker gives a container 64 MiB of /dev/shm, which a busy page fills; Chromium then crashes its tabs.
      ...(process.platform === "linux" && smallSharedMemory() ? ["--disable-dev-shm-usage"] : []),
      ...(this.options.extraArgs ?? []),
      "about:blank",
    ];
    this.stderr = "";
    const log = this.options.logFile ? openLog(this.options.logFile, executable, args) : undefined;
    const child = spawn(executable, args, { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-65_536);
      log?.write(chunk);
    });
    let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const startedAt = Date.now();
    child.on("exit", (code, signal) => {
      exited = { code, signal };
      // A crash in the first moments for want of a sandbox: the restart that follows goes without it.
      if (this.child === child && Date.now() - startedAt < 30_000) this.noteSandboxFailure();
      log?.end(`\n[exited: ${signal ?? code}]\n`);
      if (this.child === child) this.child = null;
      for (const h of [...this.exitHandlers]) h();
    });
    const fail = (o: { spawnError?: NodeJS.ErrnoException; timedOut?: boolean }) =>
      new ApiError(
        "unavailable",
        explainChromiumFailure({
          executable,
          platform: process.platform,
          stderr: this.stderr,
          code: exited?.code ?? null,
          signal: exited?.signal ?? null,
          ...o,
        }),
      );
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", (e) => reject(fail({ spawnError: e })));
    });
    const transport = pipeTransport(child);
    const verify = process.platform === "linux" && !sandboxOff && !sandboxWorks.has(executable);
    // Ready is when Chromium answers on the pipe, not when the process exists: a launch that exits at once (no
    // sandbox, a missing library) or a wrapper that never answers fails here, with what Chromium said.
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(fail({ timedOut: true }));
      }, this.options.readyTimeoutMs ?? 45_000);
      transport.onMessage((m) => {
        if (m.includes(`"id":${READY_PROBE_ID}`)) {
          clearTimeout(timeout);
          // The first sandboxed start of a program on Linux waits a moment more: a sandbox the kernel can't
          // serve crashes the GPU or renderer process just after the browser answers, taking the browser with it.
          if (!verify) resolve();
          else setTimeout(resolve, SANDBOX_SETTLE_MS);
        }
      });
      transport.onClose(() => {
        clearTimeout(timeout);
        // The exit event can come after the pipe closes; give it a moment so the reason has its exit code.
        setTimeout(() => reject(fail({})), 50);
      });
      transport.send(JSON.stringify({ id: READY_PROBE_ID, method: "Browser.getVersion" }));
    });
    if (verify) sandboxWorks.add(executable);
    transport.onMessage(() => undefined);
    transport.onClose(() => undefined);
    return { transport, width: 1280, height: 800 };
  }

  async stop() {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    this.child = null;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  onExit(handler: () => void) {
    this.exitHandlers.add(handler);
    return () => this.exitHandlers.delete(handler);
  }

  downloadDir(jobKey: string): string {
    return join(this.options.downloadRoot, jobKey);
  }
}

/** The profile's preferences; a file cut short by a crash counts as none, as Chromium would treat it. */
function readPreferences(path: string) {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  } catch {
    return {};
  }
}

/** The launch's log: what was run, then everything Chromium prints. Replaced on each launch. */
function openLog(path: string, executable: string, args: string[]) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const stream = createWriteStream(path, { flags: "w" });
    stream.on("error", () => undefined);
    stream.write(`[${new Date().toISOString()}] ${executable} ${args.join(" ")}\n`);
    return stream;
  } catch {
    return undefined;
  }
}
