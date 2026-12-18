import { randomUUID } from "node:crypto";
import { ApiError } from "@turnpanel/api";
import {
  type BrowserInput,
  type BrowserLiveState,
  type BrowserSession,
  browserInput,
  browserSession,
} from "@turnpanel/api/browser-live";
import {
  BROWSER_DESKTOP_MIN_VIEWPORT,
  BROWSER_MAX_TABS,
  type PageState,
  type TabInfo,
} from "@turnpanel/api/tools/browser";
import type { BrowserBackend, RawFrame } from "./backend.js";
import { CdpClient } from "./cdp.js";
import { cursorKeyword, cursorProbe } from "./cursor.js";
import { DOWNLOAD_MAX_BYTES, downloadViolation, sanitizeDownloadFilename } from "./downloads.js";
import { keyEvent } from "./keys.js";
import { jpegSize, LiveRelay, type LiveViewer, screencastFrameFits } from "./live.js";
import { type Device, Tab } from "./tab.js";
import type { PageToolList } from "./webmcp.js";

/** The audit actions the browser records itself (audit.md section 7). Tool calls are recorded by the registry. */
export type BrowserAuditAction =
  | "browser.started"
  | "browser.stopped"
  | "browser.stream_failed"
  | "browser.control_taken"
  | "browser.control_returned"
  | "browser.handoff_requested"
  | "browser.handoff_resolved"
  | "browser.data_cleared"
  | "browser.tab_closed";

/** A job's open tab as the end-of-turn cleanup sees it (browser.md section 4, "When the job is done"). */
export interface JobTab {
  tabId: string;
  title: string;
  url: string;
  /** Someone watches the live view on this tab now. */
  watched: boolean;
  /** A person controls the browser on this tab, or the job's handoff waits on them: never closed, never asked about. */
  personHas: boolean;
}

/** Who is acting, for tab ownership and for the audit log. A job or run owns tabs; a person acts for themselves. */
export interface BrowserActor {
  /** The job or run id: tabs belong to it. */
  owner: string;
  jobId?: string;
  personId?: string;
}

/** What the browser needs from the files of the space (browser.md section 4): uploads, saving downloads. */
export interface BrowserFiles {
  validateUpload?(personId: string | undefined, path: string): Promise<void>;
  canRead(personId: string | undefined, path: string): Promise<boolean>;
  canWrite(personId: string | undefined, path: string): Promise<boolean>;
  copy(personId: string | undefined, from: string, to: string): Promise<void>;
}

export interface BrowserServiceDeps {
  spaceId: string;
  backend: BrowserBackend;
  files: BrowserFiles;
  sessionStore?: { load(): unknown; save(state: BrowserSession | null): void };
  audit(
    action: BrowserAuditAction,
    who: { personId?: string; jobId?: string },
    details?: Record<string, unknown>,
  ): void;
  /** Tells a job's people that it is waiting for them in the browser (a notice in the job, a notification). */
  handoffNotice?(jobId: string, reason: string): void;
  /** Keeps a screenshot as an output of the job and returns its blob id. Without it the image is returned inline. */
  storeOutput?(
    jobId: string | undefined,
    mime: string,
    bytes: Uint8Array,
  ): Promise<{ blobId: string } | undefined>;
  /** Space settings. `browser.cdp` is off unless a space admin turned it on. */
  settings?: { cdpEnabled(): boolean; maxTabs(): number };
  /** Whether this person may take control now (the job's owner or the person it is waiting on). Defaults to anyone who may act. */
  mayTakeControl?(personId: string, handoffJobId: string | undefined): boolean;
  timing?: Partial<{
    idleMs: number;
    restartMs: number;
    toolTimeoutMs: number;
    settleMs: number;
    /** An automation may give up on a handoff after a while. Interactive jobs wait for ever. */
    handoffTimeoutMs: number;
    /** How long the encoder keeps running after the last viewer leaves, so a page reload doesn't restart it. */
    videoLingerMs: number;
    /** How often idle time and downloads are checked. */
    watchdogMs: number;
  }>;
}

type Status = BrowserLiveState["status"];

interface Download {
  id: string;
  guid: string;
  owner: string;
  filename: string;
  state: "downloading" | "completed" | "cancelled" | "refused";
  bytes: number;
  total: number;
  path: string;
  reason?: string;
  startedAt: number;
  lastProgressAt: number;
}

interface Handoff {
  id: string;
  jobId: string;
  owner: string;
  reason: string;
  site?: string;
  resolve(outcome: "resumed" | "signin_unavailable"): void;
  reject(err: unknown): void;
  timer?: NodeJS.Timeout;
}

interface Session {
  cdp: CdpClient;
  chromeVersion: string;
  display: { width: number; height: number };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const DEFAULT_TIMING = {
  idleMs: 10 * 60_000,
  restartMs: 1000,
  toolTimeoutMs: 60_000,
  settleMs: 250,
  handoffTimeoutMs: 0,
  videoLingerMs: 3000,
  watchdogMs: 5000,
};

/** The space's one browser session (browser.md section 2): started on first use, shared by every job. */
export class BrowserService {
  private keepWarm = false;
  private restartTimer: NodeJS.Timeout | undefined;
  private restartFailures = 0;
  private healthySince = 0;

  /** Called only after the space is ready. Retries do not hold up space startup. */
  async warm(): Promise<void> {
    this.keepWarm = true;
    try {
      await this.ensureStarted();
    } catch {
      this.scheduleRestart();
    }
  }

  private scheduleRestart(): void {
    if (!this.keepWarm || this.restartTimer || this.detached) return;
    if (this.healthySince && Date.now() - this.healthySince > 60_000) this.restartFailures = 0;
    const delay = Math.min(30_000, this.timing.restartMs * 2 ** Math.min(this.restartFailures++, 5));
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.warm();
    }, delay).unref();
  }

  private status: Status = "stopped";
  private reason: string | undefined;
  private session: Session | null = null;
  private starting: Promise<void> | null = null;
  private readonly tabs = new Map<string, Tab>(); // by our tab id
  private readonly byTarget = new Map<string, Tab>();
  private readonly byTargetPending = new Map<string, Promise<Tab | undefined>>();
  private readonly popupOpeners = new Map<string, string>();
  private readonly current = new Map<string, string>(); // owner -> tab id
  private readonly locks = new Map<string, Promise<unknown>>();
  private nextTab = 1;
  private restoring: BrowserSession | null = null;
  private savedSession = "";
  private detached = false;
  private nextDownload = 1;
  private watching: string | null = null;
  private controller: { personId: string } | null = null;
  /** The newest panel size a person in control reported (`resize`), capped at the display. */
  private panel: { personId: string; width: number; height: number } | null = null;
  private handoff: Handoff | null = null;
  private readonly downloads: Download[] = [];
  private downloadDir: string | null = null;
  private lastActivity = Date.now();
  private timers: NodeJS.Timeout[] = [];
  private stopping = false;
  private lastActor: string = "";
  /** Browser tool calls in progress, by owner, for the live view's "working" indicator. */
  private readonly inFlight = new Map<string, number>();
  private statePending = false;
  private videoStopTimer: NodeJS.Timeout | undefined;
  private videoOn = false;
  private screencastTab: Tab | null = null;
  /** Screencast frames dropped in a row for not being the tab's size. */
  private offBackend: (() => void) | null = null;
  private offFrames: (() => void) | null = null;
  private readonly timing: typeof DEFAULT_TIMING;
  /** The picture every viewer gets: H.264 from the VM's encoder, or JPEG where there is none. */
  private readonly relay: LiveRelay;
  /**
   * JPEG beside the H.264 stream, for viewers that can't decode it (a browser without WebCodecs, which is
   * any page not served over https or from localhost). Unused where the main picture is JPEG already.
   */
  private readonly stills: LiveRelay;
  /** Swaps the relay a viewer is in: called with the new relay's remover. */
  private readonly removeFromRelay = new Map<LiveViewer, (next: () => void) => void>();
  private readonly viewerInfo = new Map<
    LiveViewer,
    { canControl: boolean; jpeg: boolean; paused: boolean }
  >();

  constructor(private readonly deps: BrowserServiceDeps) {
    this.timing = { ...DEFAULT_TIMING, ...deps.timing };
    this.relay = new LiveRelay({
      requestKeyframe: () => {
        if (this.deps.backend.video) void this.requestVideo({ keyframe: true });
        else this.freshJpeg();
      },
      onActive: () => this.viewersChanged(),
      onQuality: (q) => void this.requestVideo(q),
    });
    this.stills = new LiveRelay({
      requestKeyframe: () => this.freshJpeg(),
      onActive: () => this.viewersChanged(),
      onQuality: () => undefined,
    });
  }

  /** The relay that carries JPEG pictures. */
  private get jpegRelay(): LiveRelay {
    return this.deps.backend.video ? this.stills : this.relay;
  }

  private get watched(): boolean {
    return this.relay.viewerCount + this.stills.viewerCount > 0;
  }

  /** The picture is no longer valid: every viewer waits for the next keyframe. */
  private waitingForPicture = 0;
  private pictureFallback = false;
  private pictureVersion = 0;
  private resetPictures(): void {
    this.pictureVersion++;
    this.waitingForPicture = Date.now();
    this.publishState();
    this.relay.reset();
    this.stills.reset();
  }

  // -- lifecycle ----------------------------------------------------------

  get health(): { status: Status; reason?: string } {
    return { status: this.status, ...(this.reason ? { reason: this.reason } : {}) };
  }

  get running(): boolean {
    return this.session !== null;
  }

  private touch(): void {
    this.lastActivity = Date.now();
  }

  private async ensureStarted(): Promise<Session> {
    if (this.detached)
      throw new ApiError("unavailable", "The server is restarting. Reconnect and try again.");
    if (this.session && !this.starting) return this.session;
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    await this.starting;
    if (!this.session) throw new ApiError("unavailable", "The browser could not start. Try again.");
    return this.session;
  }

  private async start(): Promise<void> {
    this.setStatus("starting");
    this.stopping = false;
    this.detached = false;
    const saved = browserSession.safeParse(this.deps.sessionStore?.load());
    this.restoring = saved.success ? saved.data : null;
    this.nextTab = this.restoring?.nextTab ?? this.nextTab;
    let startingCdp: CdpClient | undefined;
    // A host browser may be downloaded first; the live view shows how far that has got.
    const offProgress = this.deps.backend.onProgress?.((note) => this.setStatus("starting", note));
    try {
      const { transport, width, height } = await this.deps.backend.start().finally(() => offProgress?.());
      const cdp = new CdpClient(transport);
      startingCdp = cdp;
      cdp.onClose(() => void this.gone(this.endedReason()));
      cdp.on("*", (params, sessionId, method) => this.route(method, params, sessionId));
      const version = await cdp.send<{ product: string }>("Browser.getVersion");
      const chromeVersion = version.product.replace(/^.*\//, "");
      this.session = { cdp, chromeVersion, display: { width, height } };
      this.offBackend?.();
      this.offBackend = this.deps.backend.onExit(() => void this.gone(this.endedReason()));
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      const { targetInfos } = await cdp.send<{
        targetInfos: { targetId: string; type: string; url: string }[];
      }>("Target.getTargets");
      for (const t of targetInfos) if (t.type === "page") await this.attach(t.targetId, "");
      if (this.restoring) {
        for (const [owner, id] of this.restoring.current)
          if (this.tabs.get(id)?.owner === owner) this.current.set(owner, id);
        for (const [popup, opener] of this.restoring.popupOpeners)
          if (this.tabs.has(popup) && this.tabs.has(opener)) this.popupOpeners.set(popup, opener);
        const watched = this.restoring.watching ? this.tabs.get(this.restoring.watching) : undefined;
        if (watched) await this.bringToFront(watched);
      }
      this.restoring = null;
      this.timers.push(
        setInterval(() => this.watchdog(), this.timing.watchdogMs).unref(),
        setInterval(() => {
          this.relay.tick();
          this.stills.tick();
        }, 1000).unref(),
      );
      this.healthySince = Date.now();
      this.touch();
      this.deps.audit("browser.started", {}, { backend: this.deps.backend.kind });
      this.setStatus("running");
      if (this.watched) this.startSource();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.restoring = null;
      this.stopping = true;
      if (!this.session) startingCdp?.close();
      await this.teardown();
      this.setStatus("unavailable", message);
      throw err instanceof ApiError
        ? err
        : new ApiError(
            "unavailable",
            `The browser could not start: ${message}. The space's Browser settings say whether it is installed; restart the space and try again.`,
          );
    }
  }

  /** Why the browser ended by itself, with the last thing it printed when there is one (the host's Chromium). */
  private endedReason(): string {
    const said = this.deps.backend.output;
    return said ? `The browser ended: ${said}` : "The browser ended.";
  }

  /** Ends the browser. Sign-ins stay in the profile; tabs do not. */
  async stop(reason: "idle" | "requested" | "shutdown" = "requested"): Promise<void> {
    this.keepWarm = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    if (!this.session && !this.starting) {
      this.deps.sessionStore?.save(null);
      return;
    }
    await this.starting?.catch(() => undefined);
    if (!this.session) return;
    this.deps.audit("browser.stopped", {}, { reason });
    this.stopping = true;
    await this.teardown();
    this.setStatus("stopped");
  }

  /** A server restart leaves the VM browser and its tabs alive, but releases this server's resources. */
  async disconnect(): Promise<void> {
    this.keepWarm = false;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    await this.starting?.catch(() => undefined);
    if (this.deps.backend.kind !== "vm") return this.stop("shutdown");
    this.saveSession();
    this.detached = true;
    this.stopping = true;
    await this.teardown(true);
  }

  private saveSession(): void {
    if (this.detached || this.restoring || !this.session) return;
    const state: BrowserSession = {
      tabs: [...this.tabs.values()].map(({ id, targetId, owner, device, viewport }) => ({
        id,
        targetId,
        owner,
        device,
        viewport,
      })),
      watching: this.watching,
      current: [...this.current],
      popupOpeners: [...this.popupOpeners],
      nextTab: this.nextTab,
    };
    const json = JSON.stringify(state);
    if (json === this.savedSession) return;
    this.deps.sessionStore?.save(state);
    this.savedSession = json;
  }

  private async teardown(preserveBrowser = false): Promise<void> {
    const sessions = [...this.tabs.values()].map((tab) => tab.sessionId);
    for (const t of this.timers.splice(0)) clearInterval(t);
    clearTimeout(this.videoStopTimer);
    clearTimeout(this.cursorAsk?.timer);
    this.cursorAsk = undefined;
    this.stopSource();
    this.offFrames?.();
    this.offFrames = null;
    this.offBackend?.();
    this.offBackend = null;
    const s = this.session;
    this.session = null;
    this.tabs.clear();
    this.byTarget.clear();
    this.popupOpeners.clear();
    this.byTargetPending.clear();
    this.current.clear();
    this.watching = null;
    this.downloadDir = null;
    if (this.controller) {
      this.deps.audit(
        "browser.control_returned",
        { personId: this.controller.personId },
        { because: "browser stopped" },
      );
      this.controller = null;
    }
    if (this.handoff) {
      const h = this.handoff;
      this.handoff = null;
      clearTimeout(h.timer);
      h.reject(
        new ApiError(
          "unavailable",
          "The browser stopped while waiting for a person. Open the page again and ask once more.",
        ),
      );
    }
    if (preserveBrowser && s && !s.cdp.closed)
      await Promise.all(
        sessions.map((sessionId) =>
          s.cdp.send("Target.detachFromTarget", { sessionId }, undefined, 1000).catch(() => undefined),
        ),
      );
    s?.cdp.close();
    if (preserveBrowser) this.deps.backend.detach?.();
    else {
      await this.deps.backend.stop().catch(() => undefined);
      this.deps.sessionStore?.save(null);
      this.savedSession = "";
    }
    this.resetPictures();
  }

  private async gone(why: string): Promise<void> {
    if (this.stopping || !this.session) return;
    this.stopping = true;
    this.deps.audit("browser.stopped", {}, { reason: "ended", cause: why });
    this.saveSession();
    await this.teardown(this.deps.backend.kind === "vm");
    this.setStatus("crashed", why);
    this.scheduleRestart();
  }

  private memoryCheckAt = 0;
  private checkingMemory = false;
  private async maintainTabs(now: number): Promise<void> {
    if (this.checkingMemory || !this.session || this.controller || this.handoff || this.inFlight.size) return;
    this.checkingMemory = true;
    const session = this.session;
    try {
      const limit = this.deps.settings?.maxTabs() ?? BROWSER_MAX_TABS;
      const idle = [...this.tabs.values()].filter(
        (tab) => tab.id !== this.watching && now - tab.lastActivity > this.timing.idleMs,
      );
      for (const tab of idle) {
        if (this.tabs.size <= limit) break;
        await session.cdp.send("Target.closeTarget", { targetId: tab.targetId });
        this.forget(tab);
      }
      if (now - this.memoryCheckAt < 60_000) return;
      this.memoryCheckAt = now;
      for (const tab of this.tabs.values()) {
        // JS heap is portable across all Chromium backends. Native RSS remains bounded by space resources.
        const result = await tab.call<{ usedSize: number }>("Runtime.getHeapUsage", {}, 1000);
        if (this.session !== session || this.controller || this.handoff || this.inFlight.size) return;
        if (result.usedSize > 512 * 1024 * 1024 && now - tab.lastActivity > this.timing.idleMs) {
          this.notice(
            "browser_recycled",
            "The browser used too much memory and is restarting. Open your page again.",
          );
          const warm = this.keepWarm;
          await this.stop("requested");
          if (warm) await this.warm();
          break;
        }
      }
    } catch {
      // A renderer may have ended during the sample. The live stream has its own recovery deadline.
    } finally {
      this.checkingMemory = false;
    }
  }

  private watchdog(): void {
    const now = Date.now();
    void this.maintainTabs(now);
    if (this.watched && this.waitingForPicture && now - this.waitingForPicture > 1000)
      void this.recoverPicture();
    if (!this.keepWarm && !this.handoff && !this.controller && now - this.lastActivity > this.timing.idleMs) {
      void this.stop("idle");
      return;
    }
    for (const d of this.downloads) {
      if (d.state !== "downloading") continue;
      const v = downloadViolation({
        totalBytes: d.total,
        receivedBytes: d.bytes,
        startedAt: d.startedAt,
        lastProgressAt: d.lastProgressAt,
        now,
      });
      if (v)
        this.refuseDownload(
          d,
          v === "size"
            ? "It is larger than 512 MiB."
            : v === "stalled"
              ? "It stopped making progress."
              : "It took longer than 10 minutes.",
        );
    }
  }

  private refuseDownload(d: Download, reason: string): void {
    d.state = "refused";
    d.reason = reason;
    void this.session?.cdp.send("Browser.cancelDownload", { guid: d.guid }).catch(() => undefined);
  }

  private setStatus(status: Status, reason?: string): void {
    this.status = status;
    this.reason = reason;
    this.publishState();
  }

  // -- tabs -----------------------------------------------------------------

  private route(method: string, params: Record<string, unknown>, sessionId: string | undefined): void {
    if (sessionId) {
      for (const tab of this.tabs.values()) {
        if (tab.sessionId === sessionId) {
          const wasLoading = tab.loading;
          tab.handleEvent(method, params);
          if (method === "Page.frameNavigated" || method === "Page.lifecycleEvent") this.touch();
          if (
            tab.loading !== wasLoading ||
            method === "Page.javascriptDialogOpening" ||
            method === "Page.javascriptDialogClosed" ||
            method === "Page.fileChooserOpened"
          )
            this.publishState();
          if (method === "Inspector.targetCrashed") {
            this.notice("renderer_crashed", "The page crashed. Retry or restart the browser.");
            this.stopSource();
            this.resetPictures();
          }
          break;
        }
      }
      if (method === "Page.screencastFrame") this.onScreencast(sessionId, params);
      return;
    }
    switch (method) {
      case "Target.targetCreated": {
        const info = params.targetInfo as { targetId: string; type: string; openerId?: string };
        if (info.type !== "page" || this.byTarget.has(info.targetId)) break;
        // A popup belongs to whoever opened it.
        const opener = info.openerId ? this.byTarget.get(info.openerId) : undefined;
        void this.attach(info.targetId, opener?.owner ?? "").then(async (tab) => {
          if (tab && opener) {
            this.popupOpeners.set(tab.id, opener.id);
            // It takes the opener's view whether or not anyone is watching, so a desktop tab's popup isn't mobile.
            const v = tab.viewport;
            if (
              tab.device !== opener.device ||
              v.width !== opener.viewport.width ||
              v.height !== opener.viewport.height
            )
              await tab.applyDevice(opener.device, opener.viewport).catch(() => undefined);
            if (this.watching === opener.id) await this.bringToFront(tab);
          }
          if (tab && opener)
            opener.notes.push(
              `The page opened a new tab (${tab.id}). Use browser.selectTab to switch to it.`,
            );
        });
        break;
      }
      case "Target.targetInfoChanged": {
        const info = params.targetInfo as { targetId: string; url: string; title: string };
        const tab = this.byTarget.get(info.targetId);
        if (tab) {
          tab.url = info.url;
          tab.title = info.title;
          this.publishState();
        }
        break;
      }
      case "Target.targetDestroyed": {
        const tab = this.byTarget.get(String(params.targetId));
        if (tab) this.forget(tab);
        break;
      }
      case "Browser.downloadWillBegin":
        this.downloadBegan(params);
        break;
      case "Browser.downloadProgress":
        this.downloadProgress(params);
        break;
      default:
    }
  }

  private forget(tab: Tab): void {
    const openerId = this.popupOpeners.get(tab.id);
    this.popupOpeners.delete(tab.id);
    this.tabs.delete(tab.id);
    this.byTarget.delete(tab.targetId);
    for (const [owner, id] of this.current) if (id === tab.id) this.current.delete(owner);
    if (this.watching === tab.id) {
      this.watching = null;
      this.stopSource();
      const opener = openerId ? this.tabs.get(openerId) : undefined;
      if (opener) {
        this.setWatching(opener);
        void this.session?.cdp
          .send("Target.activateTarget", { targetId: opener.targetId })
          .catch(() => undefined);
      } else if (this.watched) this.startSource();
    }
    this.publishState();
  }

  private attach(targetId: string, owner: string): Promise<Tab | undefined> {
    const pending = this.byTargetPending.get(targetId);
    if (pending) return pending;
    const existing = this.byTarget.get(targetId);
    if (existing) return Promise.resolve(existing);
    const session = this.session;
    if (!session) return Promise.resolve(undefined);
    const p = (async () => {
      try {
        const { sessionId } = await session.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
          targetId,
          flatten: true,
        });
        const limit = this.deps.settings?.maxTabs() ?? BROWSER_MAX_TABS;
        if (!this.restoring && this.tabs.size >= limit) {
          await session.cdp.send("Target.closeTarget", { targetId });
          this.notice(
            "quota_exceeded",
            `The browser has reached its limit of ${limit} tabs. Close a tab before opening another.`,
          );
          return undefined;
        }
        const saved = this.restoring?.tabs.find((t) => t.targetId === targetId);
        const tab = new Tab(
          saved?.id ?? `t${this.nextTab++}`,
          targetId,
          sessionId,
          saved?.owner ?? owner,
          session.cdp,
          { settleMs: this.timing.settleMs, toolTimeoutMs: this.timing.toolTimeoutMs },
          () => session.chromeVersion,
        );
        this.tabs.set(tab.id, tab);
        this.byTarget.set(targetId, tab);
        await tab.init();
        // A new tab is a desktop Chrome; a restored one keeps its view (browser.md section 3).
        await tab.applyDevice(saved?.device ?? "desktop", saved?.viewport);
        this.publishState();
        return tab;
      } catch {
        const stale = this.byTarget.get(targetId);
        if (stale) this.forget(stale);
        // The target went away before we could attach (a popup that closed at once).
        return undefined;
      } finally {
        this.byTargetPending.delete(targetId);
      }
    })();
    this.byTargetPending.set(targetId, p);
    return p;
  }

  private ownTab(actor: BrowserActor, tabId?: string): Tab {
    const id = tabId ?? this.current.get(actor.owner);
    const tab = id ? this.tabs.get(id) : undefined;
    if (!tab || tab.owner !== actor.owner) {
      throw new ApiError(
        "not_found",
        id && tabId
          ? `You have no tab ${tabId}. browser.tabs lists yours.`
          : "You have no open tab. Open a page first with browser.open.",
      );
    }
    tab.lastActivity = Date.now();
    return tab;
  }

  private info(tab: Tab): TabInfo {
    return {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      active: this.watching === tab.id,
      owner: tab.owner,
      device: tab.device,
    };
  }

  // -- guards -----------------------------------------------------------------

  private assertAgentMayAct(): void {
    if (this.controller) {
      throw new ApiError(
        "conflict",
        "A person has taken control of the browser. Wait for them to give it back (browser.handToPerson waits for you), then carry on.",
        { reason: "person_in_control" },
      );
    }
  }

  /** One action at a time per tab, so two calls from one job cannot interleave their clicks. */
  private async serialize<T>(tab: Tab, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(tab.id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    this.locks.set(tab.id, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(tab.id) === tail) this.locks.delete(tab.id);
    }
  }

  /** Counts a tool call as in progress for its owner while it runs. */
  private async working<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    this.inFlight.set(owner, (this.inFlight.get(owner) ?? 0) + 1);
    this.publishState();
    try {
      return await fn();
    } finally {
      const left = (this.inFlight.get(owner) ?? 1) - 1;
      if (left > 0) this.inFlight.set(owner, left);
      else this.inFlight.delete(owner);
      this.publishState();
    }
  }

  private async withTab<T>(actor: BrowserActor, fn: (tab: Tab) => Promise<T>, tabId?: string): Promise<T> {
    this.assertAgentMayAct();
    await this.ensureStarted();
    const tab = this.ownTab(actor, tabId);
    return this.working(actor.owner, () =>
      this.serialize(tab, async () => {
        this.assertAgentMayAct();
        this.touch();
        this.lastActor = actor.owner;
        await this.bringToFront(tab);
        await this.prepareDownloads(actor);
        return fn(tab);
      }),
    );
  }

  private async bringToFront(tab: Tab): Promise<void> {
    if (this.watching === tab.id) return;
    await this.session?.cdp.send("Target.activateTarget", { targetId: tab.targetId }).catch(() => undefined);
    this.setWatching(tab);
  }

  private setWatching(tab: Tab): void {
    this.watching = tab.id;
    tab.lastActivity = Date.now();
    if (this.watched) {
      this.stopSource();
      this.resetPictures();
      this.startSource();
    }
    this.publishState();
  }

  /** An action's result: wait for the page to settle, then say how it looks. */
  private async acted(tab: Tab, since: number): Promise<PageState> {
    const status = await tab.settle(since);
    return tab.state(status);
  }

  // -- the tools ----------------------------------------------------------------

  async open(
    actor: BrowserActor,
    input: { url: string; device?: Device; newTab: boolean },
  ): Promise<PageState> {
    const parsed = (() => {
      try {
        return new URL(input.url);
      } catch {
        return null;
      }
    })();
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      throw new ApiError("invalid_input", "The browser opens only http and https addresses.");
    }
    this.assertAgentMayAct();
    const session = await this.ensureStarted();
    this.touch();
    let tab = input.newTab ? undefined : this.tabs.get(this.current.get(actor.owner) ?? "");
    if (tab && tab.owner !== actor.owner) tab = undefined;
    if (!tab && !input.newTab) {
      // The tab Chromium started with is nobody's: the first job takes it.
      tab = [...this.tabs.values()].find((t) => t.owner === "" && (t.url === "about:blank" || t.url === ""));
      if (tab) tab.owner = actor.owner;
    }
    if (!tab) {
      tab = await this.createTab(
        session,
        actor.owner,
        "Close some with browser.closeTab (your own), or ask a space admin to raise the limit.",
      );
    }
    this.current.set(actor.owner, tab.id);
    const target = tab;
    return this.working(actor.owner, () =>
      this.serialize(target, async () => {
        this.lastActor = actor.owner;
        await this.bringToFront(target);
        await this.prepareDownloads(actor);
        // Without a device the tab keeps its view, so an open never undoes a switch the person or the job made.
        if (input.device && target.device !== input.device) await target.applyDevice(input.device);
        const since = Date.now();
        await target.navigate(parsed.href);
        return this.acted(target, since);
      }),
    );
  }

  /** Opens a blank tab for an owner, within the space's tab limit. `hint` says how to make room. */
  private async createTab(session: Session, owner: string, hint: string): Promise<Tab> {
    const limit = this.deps.settings?.maxTabs() ?? BROWSER_MAX_TABS;
    if (this.tabs.size >= limit)
      throw new ApiError("quota_exceeded", `The space's browser already has ${limit} tabs open. ${hint}`);
    const { targetId } = await session.cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    const tab = await this.attach(targetId, owner);
    if (!tab) throw new ApiError("unavailable", "The new tab closed before it could be used. Try again.");
    tab.owner = owner;
    return tab;
  }

  snapshot(actor: BrowserActor): Promise<PageState> {
    return this.withTab(actor, (tab) => tab.state());
  }

  /** Runs an action on the job's current tab and returns the page as it looks afterwards. */
  act(actor: BrowserActor, action: (tab: Tab) => Promise<void>): Promise<PageState> {
    return this.withTab(actor, async (tab) => {
      if (tab.dialog) {
        throw new ApiError(
          "conflict",
          `A ${tab.dialog.kind} dialog is open ("${tab.dialog.message}"). Answer it with browser.handleDialog first.`,
        );
      }
      const since = Date.now();
      // A script that opens a dialog (alert, confirm) holds the page's input until someone answers it, so the
      // action may never finish on its own. Hand back what the page shows instead of waiting for it.
      const done = action(tab);
      const outcome = await Promise.race([
        done.then(() => "done" as const),
        tab.dialogOpened().then(() => "dialog" as const),
      ]);
      if (outcome === "dialog") {
        done.catch(() => undefined);
        await sleep(50);
        return tab.state();
      }
      return this.acted(tab, since);
    });
  }

  async screenshot(actor: BrowserActor, ref: number | undefined, fullPage: boolean) {
    return this.withTab(actor, async (tab) => {
      const shot = await tab.screenshot(ref, fullPage);
      const stored = await this.deps.storeOutput?.(actor.jobId, "image/png", shot.bytes);
      return {
        tabId: tab.id,
        mime: "image/png" as const,
        width: shot.width,
        height: shot.height,
        bytes: shot.bytes.length,
        ...(stored ? { blobId: stored.blobId } : { dataBase64: shot.bytes.toString("base64") }),
      };
    });
  }

  tabsOf(actor: BrowserActor): TabInfo[] {
    return [...this.tabs.values()].filter((t) => t.owner === actor.owner).map((t) => this.info(t));
  }

  async selectTab(actor: BrowserActor, tabId: string): Promise<PageState> {
    this.assertAgentMayAct();
    await this.ensureStarted();
    const tab = this.ownTab(actor, tabId);
    this.current.set(actor.owner, tab.id);
    return this.withTab(actor, (t) => t.state(), tabId);
  }

  async closeTab(actor: BrowserActor, tabId?: string) {
    this.assertAgentMayAct();
    const session = await this.ensureStarted();
    const tab = this.ownTab(actor, tabId);
    await session.cdp.send("Target.closeTarget", { targetId: tab.targetId });
    this.forget(tab);
    const rest = this.tabsOf(actor);
    const next = rest.at(-1);
    if (next) this.current.set(actor.owner, next.tabId);
    this.saveSession();
    return { closed: tab.id, tabs: rest };
  }

  /** A job's open tabs, for the end-of-turn cleanup. Never starts the browser. */
  jobTabs(owner: string): JobTab[] {
    if (!this.session) return [];
    return [...this.tabs.values()]
      .filter((t) => t.owner === owner)
      .map((t) => ({
        tabId: t.id,
        title: t.title,
        url: t.url,
        watched: this.watched && this.watching === t.id,
        personHas: (this.controller !== null && this.watching === t.id) || this.handoff?.owner === owner,
      }));
  }

  /**
   * Closes a job's tabs (all of them, or the ones in `only`) for the end-of-turn cleanup, the person's answer to it,
   * or the job being archived or deleted. Tabs opened by hand belong to a person, never to the job, so they stay;
   * so does the tab a person controls right now, and the browser itself. Never starts the browser. Answers the ids
   * it closed.
   */
  async closeJobTabs(
    owner: string,
    reason: "person" | "job-archived",
    only?: readonly string[],
  ): Promise<string[]> {
    const session = this.session;
    if (!session) return [];
    const closed: string[] = [];
    for (const tab of [...this.tabs.values()]) {
      if (tab.owner !== owner || (only && !only.includes(tab.id))) continue;
      if (this.controller !== null && this.watching === tab.id) continue;
      if (reason !== "job-archived" && this.handoff?.owner === owner) continue;
      try {
        await session.cdp.send("Target.closeTarget", { targetId: tab.targetId });
      } catch {
        // It went away by itself; forgetting it below is all that is left.
      }
      this.forget(tab);
      closed.push(tab.id);
      this.deps.audit("browser.tab_closed", { jobId: owner }, { tabId: tab.id, reason });
    }
    if (closed.length) this.saveSession();
    return closed;
  }

  back(actor: BrowserActor): Promise<PageState> {
    return this.act(actor, async (tab) => {
      if (!(await tab.back())) throw new ApiError("conflict", "There is no earlier page in this tab.");
    });
  }

  async openFrame(actor: BrowserActor, ref: number): Promise<PageState> {
    const url = await this.withTab(actor, (tab) => tab.frameUrl(ref));
    return this.open(actor, { url, device: "desktop", newTab: true });
  }

  requests(actor: BrowserActor) {
    const tab = this.tabs.get(this.current.get(actor.owner) ?? "");
    const own = tab && tab.owner === actor.owner ? tab : undefined;
    return {
      dialog: own?.dialog ?? null,
      fileChooser: own?.chooser ? { multiple: own.chooser.multiple } : null,
      downloads: this.downloadsOf(actor),
    };
  }

  handleDialog(actor: BrowserActor, accept: boolean, promptText?: string): Promise<PageState> {
    return this.withTab(actor, async (tab) => {
      const since = Date.now();
      await tab.handleDialog(accept, promptText);
      return this.acted(tab, since);
    });
  }

  async chooseFiles(actor: BrowserActor, paths: string[]): Promise<PageState> {
    for (const p of paths) {
      if (!(await this.deps.files.canRead(actor.personId, p))) {
        throw new ApiError(
          "forbidden",
          `You can't read ${p}, so it can't be uploaded. Choose a file in /work or one you have access to.`,
        );
      }
      await this.deps.files.validateUpload?.(actor.personId, p);
    }
    return this.withTab(actor, async (tab) => {
      const since = Date.now();
      await tab.chooseFiles(paths);
      return this.acted(tab, since);
    });
  }

  // -- downloads --------------------------------------------------------------

  private async prepareDownloads(actor: BrowserActor): Promise<void> {
    const dir = this.deps.backend.downloadDir(actor.owner);
    if (this.downloadDir === dir) return;
    this.downloadDir = dir;
    await this.session?.cdp.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: dir,
      eventsEnabled: true,
    });
  }

  private downloadBegan(params: Record<string, unknown>): void {
    const filename = sanitizeDownloadFilename(params.suggestedFilename);
    const owner = this.lastActor;
    const dir = this.downloadDir ?? this.deps.backend.downloadDir(owner);
    const now = Date.now();
    const d: Download = {
      id: `dl${this.nextDownload++}`,
      guid: String(params.guid),
      owner,
      filename,
      state: "downloading",
      bytes: 0,
      total: 0,
      path: `${dir}/${filename}`,
      startedAt: now,
      lastProgressAt: now,
    };
    this.downloads.push(d);
    const tab = this.tabs.get(this.current.get(owner) ?? "");
    tab?.notes.push(`A download started: ${filename} (browser.download lists it).`);
  }

  private downloadProgress(params: Record<string, unknown>): void {
    const d = this.downloads.find((x) => x.guid === params.guid);
    if (!d || d.state === "refused") return;
    const received = Number(params.receivedBytes ?? 0);
    if (received > d.bytes) d.lastProgressAt = Date.now();
    d.bytes = received;
    d.total = Number(params.totalBytes ?? 0);
    if (params.state === "completed") d.state = "completed";
    else if (params.state === "canceled") d.state = "cancelled";
    else if (d.bytes > DOWNLOAD_MAX_BYTES || d.total > DOWNLOAD_MAX_BYTES)
      this.refuseDownload(d, "It is larger than 512 MiB.");
  }

  private downloadsOf(actor: BrowserActor) {
    return this.downloads
      .filter((d) => d.owner === actor.owner)
      .map((d) => ({
        id: d.id,
        filename: d.filename,
        state: d.state,
        bytes: d.bytes,
        ...(d.state === "completed" ? { path: d.path } : {}),
        ...(d.reason ? { reason: d.reason } : {}),
      }));
  }

  async download(
    actor: BrowserActor,
    input: { action: "list" | "cancel" | "save"; id?: string; saveTo?: string },
  ) {
    if (input.action === "list") return { downloads: this.downloadsOf(actor) };
    const d = this.downloads.find((x) => x.owner === actor.owner && x.id === input.id);
    if (!d)
      throw new ApiError(
        "not_found",
        "No such download of yours. browser.download with action list shows them.",
      );
    if (input.action === "cancel") {
      if (d.state === "downloading") {
        await this.session?.cdp.send("Browser.cancelDownload", { guid: d.guid }).catch(() => undefined);
        d.state = "cancelled";
      }
    } else {
      if (!input.saveTo) throw new ApiError("invalid_input", "Say where to save it with saveTo.");
      if (d.state !== "completed") throw new ApiError("conflict", "That download hasn't finished.");
      if (!(await this.deps.files.canWrite(actor.personId, input.saveTo)))
        throw new ApiError("forbidden", `You can't write to ${input.saveTo}. Choose a path in /work.`);
      await this.deps.files.copy(actor.personId, d.path, input.saveTo);
    }
    return { downloads: this.downloadsOf(actor) };
  }

  // -- raw DevTools ------------------------------------------------------------

  async cdp(actor: BrowserActor, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.deps.settings?.cdpEnabled()) {
      throw new ApiError(
        "forbidden",
        "Raw DevTools access is off for this space. A space admin can turn it on in the space's Browser settings.",
      );
    }
    refuseCdp(method, params);
    return this.withTab(actor, (tab) => tab.call(method, params));
  }

  cdpEvents(actor: BrowserActor, domains: string[]) {
    if (!this.deps.settings?.cdpEnabled()) {
      throw new ApiError(
        "forbidden",
        "Raw DevTools access is off for this space. A space admin can turn it on in the space's Browser settings.",
      );
    }
    return this.withTab(actor, async (tab) => ({ events: await tab.collect(domains) }));
  }

  // -- saved data ----------------------------------------------------------------

  async sites(): Promise<{ domain: string; cookies: number }[]> {
    const s = await this.ensureStarted();
    const { cookies } = await s.cdp.send<{ cookies: { domain: string }[] }>("Storage.getCookies");
    const by = new Map<string, number>();
    for (const c of cookies) {
      const d = c.domain.replace(/^\./, "");
      by.set(d, (by.get(d) ?? 0) + 1);
    }
    return [...by]
      .map(([domain, count]) => ({ domain, cookies: count }))
      .sort((a, b) => a.domain.localeCompare(b.domain));
  }

  /** Runs something that needs a page's DevTools session (cache and cookie commands), using any tab or a throwaway one. */
  private async withAnySession<T>(
    fn: (send: (m: string, p?: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
  ): Promise<T> {
    const s = await this.ensureStarted();
    let tab = [...this.tabs.values()][0];
    let temporary = false;
    if (!tab) {
      const { targetId } = await s.cdp.send<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
      });
      tab = await this.attach(targetId, "");
      temporary = true;
    }
    if (!tab)
      throw new ApiError("unavailable", "The browser could not open a page to do this with. Try again.");
    const t = tab;
    try {
      return await fn((m, p = {}) => t.call(m, p));
    } finally {
      if (temporary) {
        await s.cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => undefined);
        this.forget(t);
      }
    }
  }

  async clearData(
    who: { personId?: string; jobId?: string },
    scope: "cache" | "site" | "all",
    origin?: string,
  ): Promise<void> {
    const s = await this.ensureStarted();
    const { cookies } = await s.cdp.send<{ cookies: { name: string; domain: string; path: string }[] }>(
      "Storage.getCookies",
    );
    await this.withAnySession(async (send) => {
      // Storage commands work through a page's session; on the browser's own they answer "internal error".
      const clearOrigin = (o: string) =>
        send("Storage.clearDataForOrigin", { origin: o, storageTypes: "all" }).catch(() => undefined);
      if (scope === "cache") {
        await send("Network.clearBrowserCache");
      } else if (scope === "site") {
        const host = new URL(origin as string).hostname;
        const matches = (domain: string) => {
          const d = domain.replace(/^\./, "");
          return host === d || host.endsWith(`.${d}`) || d.endsWith(`.${host}`);
        };
        for (const c of cookies.filter((c) => matches(c.domain))) {
          await send("Network.deleteCookies", { name: c.name, domain: c.domain, path: c.path });
        }
        await clearOrigin(new URL(origin as string).origin);
      } else {
        await send("Network.clearBrowserCookies");
        await send("Network.clearBrowserCache");
        const hosts = new Set(cookies.map((c) => c.domain.replace(/^\./, "")));
        for (const t of this.tabs.values()) {
          try {
            hosts.add(new URL(t.url).hostname);
          } catch {
            // about:blank and the like hold nothing.
          }
        }
        for (const host of hosts) {
          await clearOrigin(`https://${host}`);
          await clearOrigin(`http://${host}`);
        }
      }
    });
    this.deps.audit("browser.data_cleared", who, { scope, ...(origin ? { origin } : {}) });
  }

  // -- tools the page offers (WebMCP) ------------------------------------------------

  /** The WebMCP tools the page in the job's tab offers (browser.md section 4, "Tools a page offers"). */
  pageTools(actor: BrowserActor): Promise<{
    tabId: string;
    url: string;
    origin: string;
    tools: PageToolList["tools"];
    notes: string[];
  }> {
    return this.withTab(actor, async (tab) => {
      const list = await tab.pageTools();
      const notes: string[] = [];
      if (!list.secure)
        notes.push("This page isn't secure (https or localhost), so it can't offer tools through WebMCP.");
      else if (list.source === "unreadable")
        notes.push("This page has its own WebMCP that TurnPanel can't read, so its tools aren't listed.");
      else if (list.tools.length === 0)
        notes.push("This page offers no tools. Use browser.snapshot and the other browser tools instead.");
      return { tabId: tab.id, url: tab.url, origin: list.origin, tools: list.tools, notes };
    });
  }

  /**
   * Calls a WebMCP tool in the job's tab. The person watching sees which tool was used (a notice on the live
   * view), and a tab that has moved to another origin than the one the agent saw is refused.
   */
  callPageTool(
    actor: BrowserActor,
    input: { name: string; input: Record<string, unknown>; origin?: string },
  ): Promise<{ tabId: string; url: string; origin: string; name: string; result: unknown; notes: string[] }> {
    let expected: string | undefined;
    if (input.origin !== undefined) {
      try {
        expected = new URL(input.origin).origin;
      } catch {
        throw new ApiError("invalid_input", "origin is the page's origin as browser.pageTools gave it.");
      }
    }
    return this.withTab(actor, async (tab) => {
      if (tab.dialog) {
        throw new ApiError(
          "conflict",
          `A ${tab.dialog.kind} dialog is open ("${tab.dialog.message}"). Answer it with browser.handleDialog first.`,
        );
      }
      const host = siteOf(tab.url);
      this.notice("page_tool", `An agent is using "${input.name}", a tool ${host || "the page"} offers.`);
      const done = tab.callPageTool(input.name, input.input, expected, this.timing.toolTimeoutMs);
      const outcome = await Promise.race([done, tab.dialogOpened().then(() => "dialog" as const)]);
      if (outcome === "dialog") {
        done.catch(() => undefined);
        const kind = (tab.dialog as { kind: string } | null)?.kind ?? "dialog";
        throw new ApiError(
          "conflict",
          `The tool opened a ${kind} on the page and is waiting for it. Answer it with browser.handleDialog; check the page afterwards to see whether the tool finished.`,
        );
      }
      const notes = tab.notes.splice(0, tab.notes.length);
      if (outcome.userInteraction)
        notes.push(
          "The tool asked for the person's attention (requestUserInteraction). TurnPanel let it go ahead because the person watches this browser; check the page for anything it showed.",
        );
      if (!outcome.ok) {
        const details = {
          reason: outcome.error,
          origin: outcome.origin,
          ...(outcome.errorName ? { errorName: outcome.errorName } : {}),
        };
        switch (outcome.error) {
          case "origin_changed":
            throw new ApiError(
              "conflict",
              `${outcome.message} Its tools are another site's: list them again with browser.pageTools before calling one.`,
              details,
            );
          case "not_found":
            throw new ApiError(
              "not_found",
              `${outcome.message} browser.pageTools lists the tools it has now.`,
              details,
            );
          case "invalid_input":
          case "insecure":
            throw new ApiError("invalid_input", outcome.message, details);
          case "timeout":
            throw new ApiError(
              "unavailable",
              `${outcome.message} Look at the page with browser.snapshot.`,
              details,
            );
          case "too_large":
            throw new ApiError("internal", outcome.message, details);
          default:
            // As an app's own tool that fails (apps/own-tools.ts); bad input the page itself rejects is the caller's.
            throw new ApiError(
              outcome.errorName === "DataError" ? "invalid_input" : "internal",
              `The page's tool "${input.name}" failed: ${outcome.message}`,
              details,
            );
        }
      }
      let result: unknown = null;
      if (outcome.resultJson !== null) {
        try {
          result = JSON.parse(outcome.resultJson);
        } catch {
          result = outcome.resultJson;
        }
      }
      return { tabId: tab.id, url: tab.url, origin: outcome.origin, name: input.name, result, notes };
    });
  }

  /** A line for everyone watching the live view, such as which page tool an agent used. */
  private streamFailed(message: string): void {
    if (this.stopping || !this.session) return;
    this.deps.audit("browser.stream_failed", {}, { cause: message, tabId: this.watching });
    this.notice("stream_failed", message);
  }

  private notice(code: string, message: string): void {
    for (const [viewer] of this.viewerInfo) viewer.sendEvent({ type: "notice", code, message });
  }

  // -- handing to a person --------------------------------------------------------

  /** Review metadata only. Reading this never attaches a viewer. */
  pendingHandoff() {
    return this.handoff && { id: this.handoff.id, jobId: this.handoff.jobId };
  }

  /**
   * A job asks a person to do something the agent must not (sign in, a code, a payment). The job
   * waits; the person is shown the live browser and takes control; giving control back resumes the
   * job (browser.md section 3).
   */
  async handToPerson(
    actor: BrowserActor,
    reason: string,
  ): Promise<{ status: "resumed" | "signin_unavailable"; note: string; page: PageState }> {
    if (!actor.jobId) {
      throw new ApiError(
        "invalid_input",
        "Only a job can hand the browser to a person, because the person is told through the job.",
      );
    }
    if (this.handoff) {
      throw new ApiError(
        "conflict",
        "The browser is already waiting for a person (for another job). Try again after they finish.",
      );
    }
    this.assertAgentMayAct();
    await this.ensureStarted();
    const tab = this.ownTab(actor);
    await this.bringToFront(tab);
    const site = (() => {
      try {
        return new URL(tab.url).hostname;
      } catch {
        return undefined;
      }
    })();
    const outcome = await new Promise<"resumed" | "signin_unavailable">((resolve, reject) => {
      const h: Handoff = {
        id: randomUUID(),
        jobId: actor.jobId as string,
        owner: actor.owner,
        reason,
        ...(site ? { site } : {}),
        resolve,
        reject,
      };
      if (this.timing.handoffTimeoutMs > 0) {
        h.timer = setTimeout(() => {
          if (this.handoff === h)
            reject(
              new ApiError("unavailable", "Nobody took over in time. Carry on without it, or ask again."),
            );
        }, this.timing.handoffTimeoutMs);
      }
      this.handoff = h;
      this.deps.audit(
        "browser.handoff_requested",
        { personId: actor.personId, jobId: actor.jobId },
        { site },
      );
      this.deps.handoffNotice?.(actor.jobId as string, reason);
      this.publishState();
    }).finally(() => {
      const h = this.handoff;
      this.handoff = null;
      if (h) clearTimeout(h.timer);
      this.publishState();
    });
    this.deps.audit(
      "browser.handoff_resolved",
      { personId: actor.personId, jobId: actor.jobId },
      { outcome, site },
    );
    this.touch();
    const page = await tab.state();
    return {
      status: outcome,
      note:
        outcome === "resumed"
          ? "The person gave control back. Take a fresh look at the page before carrying on."
          : "The person says this site doesn't let anyone sign in this way. Don't work around it: ask the person for another route (an integration, or an API key).",
      page,
    };
  }

  // -- the live view ----------------------------------------------------------------

  private stateFor(viewer?: LiveViewer): BrowserLiveState {
    const watching = this.watching ? this.tabs.get(this.watching) : undefined;
    return {
      type: "state",
      pictureVersion: this.pictureVersion,
      status: this.status,
      ...(this.reason ? { reason: this.reason } : {}),
      tabs: [...this.tabs.values()].map((t) => ({ ...this.info(t), loading: t.loading })),
      watching: watching?.id ?? null,
      video: this.deps.backend.video && !(viewer && this.viewerInfo.get(viewer)?.jpeg) ? "h264" : "jpeg",
      controller: this.controller,
      handoff: this.handoff
        ? {
            jobId: this.handoff.jobId,
            reason: this.handoff.reason,
            ...(this.handoff.site ? { site: this.handoff.site } : {}),
          }
        : null,
      canControl: viewer ? (this.viewerInfo.get(viewer)?.canControl ?? false) : false,
      viewers: [...this.viewerInfo.values()].filter((info) => !info.paused).length,
      acting: [...this.inFlight.keys()],
      dialog: watching?.dialog ?? null,
      fileChooser: watching?.chooser ? { multiple: watching.chooser.multiple } : null,
    };
  }

  private publishState(): void {
    this.saveSession();
    if (this.statePending || this.viewerInfo.size === 0) return;
    this.statePending = true;
    queueMicrotask(() => {
      this.statePending = false;
      for (const [viewer] of this.viewerInfo) viewer.sendEvent(this.stateFor(viewer));
    });
  }

  /** Adds a viewer of the live view. Starts the encoder if it is the first. */
  addViewer(viewer: LiveViewer, opts: { canControl: boolean }): () => void {
    this.viewerInfo.set(viewer, { ...opts, jpeg: false, paused: false });
    viewer.sendEvent(this.stateFor(viewer));
    if (!this.session && !this.starting && browserSession.safeParse(this.deps.sessionStore?.load()).success)
      void this.ensureStarted().catch(() => undefined);
    let remove = this.relay.add(viewer);
    this.removeFromRelay.set(viewer, (next) => {
      remove();
      remove = next;
    });
    // Everyone else's viewer count changed.
    this.publishState();
    return () => {
      remove();
      this.removeFromRelay.delete(viewer);
      this.viewerInfo.delete(viewer);
      this.publishState();
      if (
        this.controller &&
        this.controller.personId === viewer.personId &&
        !this.hasViewerOf(viewer.personId)
      ) {
        this.giveBack(viewer.personId, "left");
      }
    };
  }

  private hasViewerOf(personId: string): boolean {
    for (const [v, info] of this.viewerInfo) if (v.personId === personId && !info.paused) return true;
    return false;
  }

  /** Moves a viewer that can't decode H.264 to the JPEG pictures (its `video` input). */
  private useJpeg(viewer: LiveViewer): void {
    const info = this.viewerInfo.get(viewer);
    if (!info || info.jpeg || !this.deps.backend.video) return;
    info.jpeg = true;
    if (!info.paused) this.removeFromRelay.get(viewer)?.(this.stills.add(viewer));
    viewer.sendEvent(this.stateFor(viewer));
  }

  private viewersChanged(): void {
    clearTimeout(this.videoStopTimer);
    if (this.session) this.startSource();
    // Linger a moment so a reload or a tab switch does not restart the encoder.
    this.videoStopTimer = setTimeout(() => this.stopUnwatched(), this.timing.videoLingerMs);
    this.videoStopTimer.unref();
  }

  private viewportOfWatched(): { width: number; height: number } | undefined {
    const tab = this.watching ? this.tabs.get(this.watching) : undefined;
    return tab?.viewport;
  }

  /** Starts whichever pictures someone is watching: the encoder, the JPEG screencast, or both. */
  private startSource(): void {
    if (!this.session) return;
    const video = this.deps.backend.video;
    if (video && !this.videoOn && this.relay.viewerCount > 0) {
      this.videoOn = true;
      this.offFrames?.();
      this.offFrames = video.onFrame((f) => this.relay.publish(f));
      void this.requestVideo({ keyframe: true });
    }
    if (this.screencastTab || this.jpegRelay.viewerCount === 0) return;
    const tab = this.watching ? this.tabs.get(this.watching) : [...this.tabs.values()][0];
    if (!tab) return;
    this.screencastTab = tab;
    this.waitingForPicture = Date.now();
    // A screencast that starts sends the page as it is now, whether or not it repaints: the first picture.
    this.castOn(tab);
  }

  private castOn(tab: Tab): void {
    void tab
      .call("Page.startScreencast", {
        format: "jpeg",
        quality: 60,
        maxWidth: tab.viewport.width,
        maxHeight: tab.viewport.height,
        everyNthFrame: 1,
      })
      .catch((err) => this.streamFailed(`The browser screencast could not start: ${String(err)}`));
  }

  /**
   * A JPEG picture of the page as it is now, for a new viewer or after a reset. CDP screencast sends a frame
   * only when the page paints, so a page that is not changing sends none; but a screencast that starts sends
   * the current picture at once, so it is started again, at the tab's current viewport. (A still from
   * Page.captureScreenshot, used for this before, can go unanswered for good just after a tab or device switch,
   * and can come back at the old size.)
   */
  private async recoverPicture(): Promise<void> {
    const tab = this.screencastTab;
    if (!tab || this.pictureFallback || this.jpegRelay.viewerCount === 0) return;
    this.pictureFallback = true;
    const version = this.pictureVersion;
    const viewport = tab.viewport;
    this.freshJpeg();
    try {
      // Some Chromium versions lose a screencast while a navigation and viewport change overlap.
      // A bounded still primes the relay while the restarted screencast catches up.
      const result = await tab.call<{ data: string }>(
        "Page.captureScreenshot",
        {
          format: "jpeg",
          quality: 60,
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: viewport.width, height: viewport.height, scale: 1 },
        },
        1000,
      );
      const payload = Buffer.from(result.data, "base64");
      const size = jpegSize(payload);
      if (
        version !== this.pictureVersion ||
        this.screencastTab !== tab ||
        size?.width !== tab.viewport.width ||
        size.height !== tab.viewport.height
      )
        return;
      this.waitingForPicture = 0;
      this.jpegRelay.publish({
        codec: "jpeg",
        keyframe: true,
        captureTime: Date.now(),
        width: size.width,
        height: size.height,
        payload,
      });
    } catch (err) {
      this.streamFailed(`The browser picture did not arrive: ${String(err)}`);
    } finally {
      this.pictureFallback = false;
    }
  }

  private freshJpeg(): void {
    const tab = this.screencastTab;
    if (!tab || this.jpegRelay.viewerCount === 0) return;
    void tab.call("Page.stopScreencast").catch(() => undefined);
    this.castOn(tab);
  }

  /** The watched tab's viewport changed (a resize): every picture source starts again at the new size. */
  private restartPictures(): void {
    this.resetPictures();
    const tab = this.screencastTab;
    if (tab) {
      // The screencast's largest frame was the old viewport: a larger one would come out scaled down and blurred.
      void tab.call("Page.stopScreencast").catch(() => undefined);
      this.castOn(tab);
    }
    void this.requestVideo({ keyframe: true });
  }

  private stopSource(): void {
    this.stopVideo();
    this.stopScreencast();
  }

  /** Stops the pictures nobody watches any more. */
  private stopUnwatched(): void {
    if (this.relay.viewerCount === 0) this.stopVideo();
    if (this.jpegRelay.viewerCount === 0) this.stopScreencast();
  }

  private stopVideo(): void {
    if (!this.videoOn) return;
    this.videoOn = false;
    this.relay.clear();
    void this.deps.backend.video?.request({ on: false }).catch(() => undefined);
    this.offFrames?.();
    this.offFrames = null;
  }

  private stopScreencast(): void {
    const tab = this.screencastTab;
    this.screencastTab = null;
    this.jpegRelay.clear();
    if (tab && this.tabs.has(tab.id)) void tab.call("Page.stopScreencast").catch(() => undefined);
  }

  private requestVideo(p: { keyframe?: boolean; bitrate?: number; fps?: number }): Promise<void> {
    const video = this.deps.backend.video;
    if (!video || !this.videoOn) return Promise.resolve();
    const size = this.viewportOfWatched();
    const q = this.relay.quality;
    return video
      .request({
        on: true,
        bitrate: p.bitrate ?? q.bitrate,
        fps: p.fps ?? q.fps,
        ...(p.keyframe ? { keyframe: true } : {}),
        ...(size ? { width: size.width, height: size.height } : {}),
      })
      .catch((err) => this.streamFailed(`The browser video source could not start: ${String(err)}`));
  }

  private onScreencast(sessionId: string, params: Record<string, unknown>): void {
    const tab = this.screencastTab;
    if (!tab || tab.sessionId !== sessionId) return;
    const meta = params.metadata as { deviceWidth: number; deviceHeight: number; timestamp?: number };
    void tab.call("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
    const payload = Buffer.from(String(params.data), "base64");
    // A frame painted before a device switch or a resize can still arrive after it: shown, it would stretch the
    // picture to the old shape (and put clicks in the wrong place) until the page next repaints.
    if (!screencastFrameFits(meta, payload, tab.viewport)) {
      // Recover even if a still at the new size already arrived but the screencast stayed at the old size.
      this.waitingForPicture ||= Date.now();
      return;
    }
    const frame: RawFrame = {
      codec: "jpeg",
      keyframe: true,
      captureTime: Date.now(),
      width: tab.viewport.width,
      height: tab.viewport.height,
      payload,
    };
    this.waitingForPicture = 0;
    this.jpegRelay.publish(frame);
  }

  // -- taking control and sending input -----------------------------------------------

  /** Handles one input message from a viewer's subscription. Returns a message to show the viewer, if it was refused. */
  async handleInput(
    viewer: LiveViewer,
    raw: unknown,
  ): Promise<{ code: string; message: string } | undefined> {
    const parsed = browserInput.safeParse(raw);
    if (!parsed.success)
      return { code: "invalid_input", message: "That isn't an input the browser understands." };
    const input: BrowserInput = parsed.data;
    const info = this.viewerInfo.get(viewer);
    if (input.type === "pause") {
      if (!info || info.paused === input.paused) return;
      info.paused = input.paused;
      this.removeFromRelay.get(viewer)?.(
        info.paused ? () => undefined : (info.jpeg ? this.stills : this.relay).add(viewer),
      );
      if (info.paused) {
        // A warm viewer must not keep capture running, or prevent the agent from using the browser.
        this.stopUnwatched();
        if (this.controller?.personId === viewer.personId && !this.hasViewerOf(viewer.personId))
          this.giveBack(viewer.personId, "left");
      }
      this.publishState();
      return;
    }
    if (input.type === "ack") {
      // Not activity: a viewer sends these all the time it watches, and they must not keep the browser awake.
      if (info && !info.jpeg && !info.paused) this.relay.ack(viewer, input.seq);
      return;
    }
    if (info?.paused && input.type !== "video") return;
    this.touch();
    switch (input.type) {
      case "keyframe":
        if (this.deps.backend.video) void this.requestVideo({ keyframe: true });
        this.freshJpeg();
        return;
      case "video":
        if (input.codec === "jpeg") this.useJpeg(viewer);
        return;
      case "watch": {
        const tab = this.tabs.get(input.tabId);
        if (!tab) return { code: "not_found", message: "That tab is closed." };
        await this.session?.cdp
          .send("Target.activateTarget", { targetId: tab.targetId })
          .catch(() => undefined);
        this.setWatching(tab);
        return;
      }
      case "take":
        if (!info?.canControl)
          return {
            code: "forbidden",
            message: "You can watch the browser but not take control of it in this space.",
          };
        if (this.controller) {
          return this.controller.personId === viewer.personId
            ? undefined
            : { code: "conflict", message: "Someone else has control of the browser right now." };
        }
        if (this.deps.mayTakeControl && !this.deps.mayTakeControl(viewer.personId, this.handoff?.jobId)) {
          return {
            code: "forbidden",
            message: "Only the person this job is waiting on, or its owner, can take control.",
          };
        }
        this.controller = { personId: viewer.personId };
        this.deps.audit(
          "browser.control_taken",
          { personId: viewer.personId, jobId: this.handoff?.jobId },
          { tab: this.watching },
        );
        this.publishState();
        return;
      case "give_back":
        if (this.controller?.personId === viewer.personId) this.giveBack(viewer.personId, "gave back");
        return;
      case "signin_unavailable":
        if (this.controller?.personId !== viewer.personId || !this.handoff) return;
        this.giveBack(viewer.personId, "signin unavailable");
        this.handoff?.resolve("signin_unavailable");
        return;
      default:
    }
    // Everything else drives the page, and only the person in control may.
    if (this.controller?.personId !== viewer.personId) {
      return { code: "conflict", message: "Take control first to use the browser." };
    }
    try {
      if (input.type === "restart") {
        const warm = this.keepWarm;
        await this.stop("requested");
        this.keepWarm = warm;
        try {
          await this.ensureStarted();
        } catch (err) {
          this.scheduleRestart();
          throw err;
        }
        // Teardown releases control, so a restart cannot silently retain takeover.
      } else if (input.type === "new_tab") await this.personOpensTab(viewer.personId, input.url);
      else if (input.type === "close_tab") await this.personClosesTab(input.tabId);
      else {
        await this.drive(input);
        if (input.type === "mouse" || input.type === "wheel") this.probeCursor(viewer, input.x, input.y);
      }
    } catch (err) {
      if (err instanceof ApiError) return { code: err.code, message: err.message };
      throw err;
    }
    return undefined;
  }

  private giveBack(personId: string, because: string): void {
    if (!this.controller || this.controller.personId !== personId) return;
    this.controller = null;
    this.deps.audit("browser.control_returned", { personId, jobId: this.handoff?.jobId }, { because });
    // Giving control back is how a person says they have finished what the job asked for.
    if (because === "gave back") this.handoff?.resolve("resumed");
    this.publishState();
  }

  /**
   * The person in control opens a tab (browser.md section 3): owned by them, watched at once, and taken to
   * `url` when one is given. Starts the browser if it is off. The blank tab Chromium started with is used first.
   */
  private async personOpensTab(personId: string, raw: string | undefined): Promise<void> {
    const url = raw === undefined ? undefined : webAddress(raw);
    const session = await this.ensureStarted();
    const owner = `person:${personId}`;
    let tab = [...this.tabs.values()].find(
      (t) => t.owner === "" && (t.url === "about:blank" || t.url === ""),
    );
    if (tab) tab.owner = owner;
    else
      tab = await this.createTab(
        session,
        owner,
        "Close one with its x, or ask a space admin to raise the limit.",
      );
    // A person's tab starts in the desktop view, fitting their panel; a job's starts in desktop at the default size.
    const panel = this.panel?.personId === personId ? this.panel : undefined;
    await tab
      .applyDevice("desktop", panel ? { width: panel.width, height: panel.height } : undefined)
      .catch(() => undefined);
    this.saveSession();
    await session.cdp.send("Target.activateTarget", { targetId: tab.targetId }).catch(() => undefined);
    this.setWatching(tab);
    if (url) await tab.navigate(url.href);
  }

  /**
   * The person in control closes any tab. A job that owned it finds it gone the next time it acts (its tools
   * answer `not_found`, and `open` makes a new one), because `forget` clears the job's current tab.
   */
  private async personClosesTab(tabId: string): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) throw new ApiError("not_found", "That tab is already closed.");
    const wasWatched = this.watching === tab.id;
    await this.session?.cdp.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => undefined);
    this.forget(tab);
    const next = this.watching ? this.tabs.get(this.watching) : [...this.tabs.values()].at(-1);
    if (wasWatched && next) {
      await this.session?.cdp
        .send("Target.activateTarget", { targetId: next.targetId })
        .catch(() => undefined);
      this.setWatching(next);
    }
  }

  /** The pointer last sent to each viewer, and the point waiting to be asked about. */
  private cursorSent = new WeakMap<LiveViewer, string>();
  private cursorAsk:
    | { viewer: LiveViewer; x: number; y: number; timer: NodeJS.Timeout | undefined }
    | undefined;

  /**
   * Asks the watched page which pointer it shows under the mouse, at most every 50 ms while the mouse moves, and
   * tells the person in control when it changes (browser.md section 3).
   */
  private probeCursor(viewer: LiveViewer, x: number, y: number): void {
    if (this.cursorAsk) {
      Object.assign(this.cursorAsk, { viewer, x, y });
      return;
    }
    const ask: { viewer: LiveViewer; x: number; y: number; timer: NodeJS.Timeout | undefined } = {
      viewer,
      x,
      y,
      timer: undefined,
    };
    this.cursorAsk = ask;
    ask.timer = setTimeout(() => {
      this.cursorAsk = undefined;
      const tab = this.watching ? this.tabs.get(this.watching) : undefined;
      if (!tab) return;
      void tab
        .call<{ result?: { value?: unknown } }>("Runtime.evaluate", {
          expression: cursorProbe(ask.x, ask.y),
          returnByValue: true,
        })
        .then((r) => {
          const cursor = cursorKeyword(r.result?.value);
          if (this.cursorSent.get(ask.viewer) === cursor) return;
          this.cursorSent.set(ask.viewer, cursor);
          ask.viewer.sendEvent({ type: "cursor", cursor });
        })
        .catch(() => undefined);
    }, 50);
    ask.timer.unref?.();
  }

  private async drive(input: BrowserInput): Promise<void> {
    const tab = this.watching ? this.tabs.get(this.watching) : undefined;
    if (!tab) return;
    tab.lastActivity = Date.now();
    const ignore = () => undefined;
    switch (input.type) {
      case "dialog":
        await tab.handleDialog(input.accept, input.promptText);
        this.publishState();
        return;
      case "files": {
        const actor = { owner: `person:${this.controller?.personId}`, personId: this.controller?.personId };
        for (const path of input.paths) {
          if (!(await this.deps.files.canRead(actor.personId, path)))
            throw new ApiError("forbidden", "Choose files you can read in this space.");
        }
        if (tab.chooser) {
          await tab.chooseFiles(input.paths);
          this.publishState();
        }
        return;
      }
      case "mouse": {
        const type =
          input.action === "move" ? "mouseMoved" : input.action === "down" ? "mousePressed" : "mouseReleased";
        const buttons =
          input.action === "up" || input.button === "none"
            ? 0
            : ({ left: 1, right: 2, middle: 4 } as const)[input.button];
        await tab
          .call("Input.dispatchMouseEvent", {
            type,
            x: input.x,
            y: input.y,
            button: input.button,
            buttons,
            clickCount: input.action === "move" ? 0 : input.clickCount,
            modifiers: input.modifiers,
          })
          .catch(ignore);
        return;
      }
      case "wheel":
        await tab
          .call("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: input.x,
            y: input.y,
            deltaX: input.dx,
            deltaY: input.dy,
            modifiers: input.modifiers,
          })
          .catch(ignore);
        return;
      case "key":
        await tab.call("Input.dispatchKeyEvent", keyEvent(input)).catch(ignore);
        return;
      case "paste":
        await tab.call("Input.insertText", { text: input.text }).catch(ignore);
        return;
      case "navigate": {
        await tab.navigate(webAddress(input.url).href);
        return;
      }
      case "history":
        if (input.action === "reload") await tab.call("Page.reload", {}).catch(ignore);
        else if (input.action === "stop") await tab.call("Page.stopLoading", {}).catch(ignore);
        else if (!(await tab.go(input.action === "back" ? -1 : 1)))
          throw new ApiError(
            "conflict",
            input.action === "back" ? "There is no earlier page in this tab." : "There is no later page.",
          );
        return;
      case "device":
        if (tab.device !== input.device) {
          // Desktop follows the panel of the person switching (browser.md section 3), as it did before a switch to
          // mobile: the picture is then shown at one pixel per pixel, not scaled down from the default size.
          const panel =
            input.device === "desktop" && this.panel?.personId === this.controller?.personId
              ? this.panel
              : undefined;
          await tab
            .applyDevice(input.device, panel ? { width: panel.width, height: panel.height } : undefined)
            .catch(ignore);
          // Sites choose their layout when the page loads, by the user agent and the viewport, so the page is loaded
          // again in the new view (as v1 did); a blank tab has nothing to load.
          if (tab.url && tab.url !== "about:blank") await tab.call("Page.reload", {}).catch(ignore);
          this.publishState();
          if (this.watched) {
            // The picture changes size: start the capture again at the new viewport.
            this.stopSource();
            this.resetPictures();
            this.startSource();
          }
        }
        return;
      case "resize":
        // A desktop tab follows the controller's panel; a mobile tab keeps its emulated device size (browser.md section 3).
        {
          const size = desktopFit(input, this.session?.display);
          // Kept for a switch to desktop later, which then fits the panel at once.
          if (this.controller) this.panel = { personId: this.controller.personId, ...size };
          if (tab.device !== "desktop") return;
          if (tab.viewport.width === size.width && tab.viewport.height === size.height) return;
          await tab.applyDevice("desktop", size).catch(ignore);
          this.saveSession();
          if (this.watched) this.restartPictures();
        }
        return;
      default:
    }
  }
}

/**
 * The desktop viewport for a panel: the panel's size, capped at the display and no smaller than the desktop minimum
 * (browser.md section 3), so a narrow panel never leaves a desktop tab narrow enough for a site's phone layout.
 */
export function desktopFit(
  panel: { width: number; height: number },
  display?: { width: number; height: number },
): { width: number; height: number } {
  const max = display ?? { width: Number.POSITIVE_INFINITY, height: Number.POSITIVE_INFINITY };
  const fit = (n: number, min: number, cap: number) =>
    Math.min(Math.max(Math.round(n), Math.min(min, cap)), cap);
  return {
    width: fit(panel.width, BROWSER_DESKTOP_MIN_VIEWPORT.width, max.width),
    height: fit(panel.height, BROWSER_DESKTOP_MIN_VIEWPORT.height, max.height),
  };
}

/** The host of an address, for messages; empty when it has none. */
function siteOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** An address a person typed: a bare host gets https. Only http and https open (browser.md section 3). */
function webAddress(raw: string): URL {
  let url: URL | null = null;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    url = null;
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new ApiError("invalid_input", "The browser opens only http and https addresses.");
  }
  return url;
}

const CDP_DENIED_DOMAINS = new Set([
  "Storage",
  "IndexedDB",
  "DOMStorage",
  "Browser",
  "Target",
  "Fetch",
  "Security",
  "SystemInfo",
  "IO",
  "Tracing",
]);
const CDP_DENIED_METHODS = new Set([
  "Network.getCookies",
  "Network.getAllCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "Network.loadNetworkResource",
  "Page.setDownloadBehavior",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.captureSnapshot",
]);

/**
 * Rules for browser.cdp (browser.md section 4). Navigation is limited to http(s); reading cookies, storage and
 * anything that can return credentials is refused. Scripts that name those APIs are refused too, which
 * is a guard against accidents rather than a wall: the page's own scripts can still reach what the page can.
 */
export function refuseCdp(method: string, params: Record<string, unknown>): void {
  const domain = method.split(".")[0] ?? "";
  if (CDP_DENIED_DOMAINS.has(domain) || CDP_DENIED_METHODS.has(method)) {
    throw new ApiError(
      "forbidden",
      `${method} is not available through browser.cdp: it can read or change saved data or credentials.`,
    );
  }
  if (method === "Page.navigate" || method === "Page.navigateToHistoryEntry") {
    if (method === "Page.navigate") {
      let proto = "";
      try {
        proto = new URL(String(params.url)).protocol;
      } catch {
        // Falls through to the refusal below.
      }
      if (proto !== "http:" && proto !== "https:") {
        throw new ApiError("forbidden", "Page.navigate takes only http and https addresses.");
      }
    }
  }
  if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
    const text = String(params.expression ?? params.functionDeclaration ?? "");
    if (/cookie|localStorage|sessionStorage|indexedDB|credentials\.get|password/i.test(text)) {
      throw new ApiError(
        "forbidden",
        "A script that reads cookies, storage or credentials is refused by browser.cdp.",
      );
    }
  }
}
