import { type Topic, terminalTools } from "@turnpanel/api";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import type { ApiClient } from "../api/client";
import type { Channel, StreamClient } from "../api/stream";
import { writeClipboard } from "../design/clipboard";
import { isLowSpecDevice } from "../design/device";
import { toast } from "../design/toast";
import { openExternal } from "../shell/desktop";
import { isMac } from "../shell/shortcuts";
import {
  EchoPolicy,
  EchoReconciler,
  isSensitivePrompt,
  ReattachCoalescer,
  type SafetyContext,
  type SyncState,
  syncState,
} from "./echo";
import { macShellEditing, passThrough, pasteShortcut, terminalAction } from "./keys";
import { TERMINAL_FONT_FAMILY, terminalTheme } from "./theme";

export type TerminalStatus = "starting" | "running" | "exited" | "failed";

export interface SessionDeps {
  api: ApiClient;
  stream: StreamClient;
  spaceId: string;
  /** Something about the tab changed (status, title, bell): the tab strip redraws. */
  onChange(): void;
  /** The terminal now runs under a new id (it was restarted): the tab list is saved again. */
  onRestarted(): void;
}

/** Base64 from the stream to the bytes xterm writes. */
function bytesOf(base64: string): Uint8Array {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** Where a terminal's element waits while no surface shows it, so xterm keeps a real layout to measure. */
function parking(): HTMLElement {
  let lot = document.getElementById("terminal-parking");
  if (!lot) {
    lot = document.createElement("div");
    lot.id = "terminal-parking";
    lot.setAttribute("aria-hidden", "true");
    Object.assign(lot.style, {
      position: "fixed",
      left: "-10000px",
      top: "0",
      width: "800px",
      height: "480px",
      visibility: "hidden",
      pointerEvents: "none",
    });
    document.body.append(lot);
  }
  return lot;
}

let nextKey = 1;

/** A guess shown before the shell answers is dropped for the real screen after this long without output. */
const PREDICTION_EXPIRY_MS = 1200;
/** Output that arrives in adjacent frames is let land together before a guess is replaced. */
const RECONCILE_QUIET_MS = 24;

const DIM = "\x1b[2m";
const PLAIN = "\x1b[0m";

/**
 * One tab's terminal: an xterm.js instance on `terminal:<spaceId>:<terminalId>` (api.md section 4). It lives outside
 * React so it keeps running, and keeps its screen, while no surface shows it; a surface borrows its element.
 */
export class TerminalSession {
  /** The tab's own id, stable across restarts. */
  readonly key = `tab${nextKey++}`;
  readonly el: HTMLDivElement;
  readonly term: Terminal;
  readonly search: SearchAddon;
  private readonly fit: FitAddon;
  terminalId: string | null = null;
  shared: terminalTools.TerminalSummary | null = null;
  typing: "agent" | "person" | null = null;
  writable = true;
  status: TerminalStatus = "starting";
  exit: { code: number | null; signal: string | null } | null = null;
  error: string | null = null;
  /** A name the person gave the tab; wins over the shell's title. */
  name: string | null;
  oscTitle: string | null = null;
  cwd: string | null = null;
  /** The bell rang while the tab was hidden. */
  bell = false;
  /** Bumped when the bell rings, so a showing surface can flash. */
  bellCount = 0;
  /** The phone keys' Ctrl: the next key typed is sent as its control character. */
  ctrlLatched = false;
  shown = false;
  private channel: Channel | null = null;
  /**
   * Set from the moment a subscription is made until the server's replay arrives. The server puts a chunk on its own
   * screen before it sends it, so a chunk that comes in before the replay is already inside it: it is dropped here,
   * which is what keeps output from being drawn twice after a reattach.
   */
  private awaitingReplay = true;
  /** The screen on show came from the server's replay and has been parsed. */
  private hydrated = false;
  /** The stream dropped since the last check that the shell is still there. */
  private lost = false;
  private readonly serializer = new SerializeAddon();
  private readonly echo = new EchoPolicy();
  private readonly reconciler = new EchoReconciler();
  private readonly reattach = new ReattachCoalescer();
  private readonly decoder = new TextDecoder();
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private pasteFallback: AbortController | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopStatus: () => void;
  private observer: ResizeObserver | null = null;
  private disposed = false;
  private noticeAt = 0;
  private webglTried = false;
  private webgl: WebglAddon | null = null;
  private readonly scrollback: number;

  constructor(
    private readonly d: SessionDeps,
    opts: { existing?: terminalTools.TerminalSummary; name?: string | null } = {},
  ) {
    this.name = opts.name ?? null;
    this.scrollback = isLowSpecDevice() ? 1500 : 5000;
    this.el = document.createElement("div");
    this.el.className = "terminal-host h-full w-full";
    parking().append(this.el);
    this.term = new Terminal({
      cursorBlink: true,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: this.scrollback,
      allowProposedApi: true,
      macOptionIsMeta: false,
      rightClickSelectsWord: false,
      theme: terminalTheme(),
    });
    this.fit = new FitAddon();
    this.search = new SearchAddon();
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.loadAddon(this.serializer);
    this.term.loadAddon(new WebLinksAddon((_e, uri) => openExternal(uri)));
    try {
      this.term.loadAddon(new Unicode11Addon());
      this.term.unicode.activeVersion = "11";
    } catch {
      // The default width table stays.
    }
    this.term.open(this.el);
    this.wire();
    this.stopStatus = d.stream.onStatusChange((s) => this.onStream(s));
    if (opts.existing) {
      this.shared = opts.existing.jobId ? opts.existing : null;
      this.writable = !this.shared;
      this.name ??= opts.existing.title ?? null;
      this.terminalId = opts.existing.terminalId;
      this.cwd = opts.existing.cwd;
      this.status = opts.existing.running ? "running" : "exited";
      this.subscribe(opts.existing.topic);
    } else void this.start();
  }

  /**
   * WebGL draws fastest; when it can't start, on constrained hardware, or when it loses its context, xterm's DOM
   * renderer takes over. It starts the first time the terminal is shown, since a WebGL canvas sized while parked
   * off screen draws at the wrong scale, and releases when parked so hidden tabs hold no GPU contexts.
   */
  private useWebgl(): void {
    if (this.webglTried || isLowSpecDevice() || typeof WebGL2RenderingContext === "undefined") return;
    this.webglTried = true;
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        if (this.webgl === webgl) this.webgl = null;
        webgl.dispose();
      });
      this.term.loadAddon(webgl);
      this.webgl = webgl;
    } catch {
      // xterm's DOM renderer stays.
    }
  }

  private releaseWebgl(): void {
    if (!this.webgl) return;
    const webgl = this.webgl;
    this.webgl = null;
    this.webglTried = false;
    try {
      webgl.dispose();
    } catch {
      // Already disposed or context lost.
    }
  }

  get title(): string {
    if (this.name) return this.name;
    if (this.oscTitle) return this.oscTitle;
    return this.cwd ? `bash ${shortPath(this.cwd)}` : "bash";
  }

  private wire(): void {
    const mac = isMac();
    // Catch the native event before xterm stops it from bubbling. xterm still handles the paste itself.
    this.el.addEventListener(
      "paste",
      (event) => {
        this.cancelPendingPaste();
        // xterm reads clipboardData synchronously. Don't also leave a copy in its hidden textarea.
        if (event.clipboardData) event.preventDefault();
      },
      true,
    );
    this.el.addEventListener("focusout", () => this.cancelPendingPaste());
    this.term.attachCustomKeyEventHandler((e) => {
      // Option+Backspace and the Cmd chords edit the shell's line; they are sent whole and never guessed at.
      const editing = macShellEditing(e, mac);
      if (editing !== null) {
        e.preventDefault();
        this.type(editing);
        return false;
      }
      if (e.type !== "keydown") return !terminalAction(e, mac) && !passThrough(e, mac);
      // The surface's own keys (new tab, close, switch, clear, find) bubble to it.
      if (terminalAction(e, mac)) return false;
      if (!mac && e.ctrlKey && e.shiftKey && e.code === "KeyC") {
        if (this.term.hasSelection()) void writeClipboard(this.term.getSelection()).catch(() => {});
        e.preventDefault();
        return false;
      }
      if (pasteShortcut(e, mac)) {
        if (!e.repeat && this.writable) this.schedulePasteFallback();
        return false;
      }
      return !passThrough(e, mac);
    });
    this.term.onData((data) => this.type(data));
    this.term.onResize(({ cols, rows }) => this.sendSize(cols, rows));
    this.term.onTitleChange((title) => {
      this.oscTitle = title.trim() || null;
      this.d.onChange();
    });
    this.term.onBell(() => {
      this.bellCount++;
      if (!this.shown) this.bell = true;
      this.d.onChange();
    });
    // OSC 7 is how a shell says where it is (file://host/path).
    this.term.parser.registerOscHandler(7, (data) => {
      try {
        this.cwd = decodeURIComponent(new URL(data).pathname);
        this.d.onChange();
      } catch {
        // Not a file address; ignore it.
      }
      return true;
    });
    // Copy on selection, as most terminals do.
    this.el.addEventListener("mouseup", () => {
      if (this.term.hasSelection()) void writeClipboard(this.term.getSelection()).catch(() => {});
    });
  }

  /**
   * Typing from xterm or the phone keys. While a personal shell has ended, Enter starts a new one. A job's terminal
   * never restarts from a key: running its command again can have side effects, so only Restart does that.
   */
  type(data: string): void {
    if (this.shared && !this.writable) return;
    if (this.status === "exited" || this.status === "failed") {
      if (data === "\r" && !this.shared) void this.restart();
      return;
    }
    let out = data;
    if (this.ctrlLatched && data.length === 1) {
      const code = data.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
      this.ctrlLatched = false;
      this.d.onChange();
    }
    if (!(this.shared?.waiting && this.shared.controller)) this.guess(out);
    this.channel?.input({ data: out });
  }

  /** What the readout on the terminal says, or null when the shell has ended or the tab has no terminal yet. */
  get sync(): SyncState | null {
    if (this.status === "exited" || this.status === "failed") return null;
    const stream = this.d.stream.currentStatus();
    const transport =
      this.status === "starting" || stream === "idle" || stream === "connecting"
        ? "connecting"
        : stream === "open"
          ? "connected"
          : "disconnected";
    return syncState(transport, this.hydrated, this.reconciler.pending);
  }

  private safety(): SafetyContext {
    const buffer = this.term.buffer?.active;
    const line = buffer?.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true);
    return {
      alternateScreen: buffer?.type === "alternate",
      mouseTracking: (this.term.modes?.mouseTrackingMode ?? "none") !== "none",
      sensitivePrompt: isSensitivePrompt(line ?? ""),
    };
  }

  /** Draws a typed character before the shell echoes it, when that is safe; the real output replaces it. */
  private guess(data: string): void {
    if (!this.hydrated || this.awaitingReplay || this.d.stream.currentStatus() !== "open") return;
    const safety = this.safety();
    this.echo.observeInput(data, safety);
    const shown = this.echo.presentation(data, safety);
    if (shown === null) return;
    if (!this.reconciler.pending) {
      this.reconciler.begin(this.serializer.serialize({ scrollback: this.scrollback }));
      this.d.onChange();
    }
    this.term.write(shown);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = setTimeout(() => this.reconcile(true), PREDICTION_EXPIRY_MS);
  }

  private dropGuess(): void {
    const wasPending = this.reconciler.pending;
    this.reconciler.clear();
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.reconcileTimer = null;
    this.expiryTimer = null;
    if (wasPending) this.d.onChange();
  }

  /** Puts the real screen (the snapshot taken before the guess, plus the output since) where the guess was. */
  private reconcile(expired = false): void {
    if (!this.reconciler.pending) return;
    if (expired) this.echo.timeout();
    // An empty write is a barrier: the reset can't overtake guesses xterm has taken but not parsed yet.
    this.term.write("", () => {
      const replay = this.reconciler.rollback();
      this.dropGuess();
      if (replay === null) return;
      this.term.reset();
      this.term.write(replay);
    });
  }

  /** The phone keys' Ctrl: on, the next key typed goes as its control character. */
  latchCtrl(on: boolean): void {
    this.ctrlLatched = on;
    this.d.onChange();
  }

  private async start(cwd?: string): Promise<void> {
    this.status = "starting";
    this.error = null;
    this.d.onChange();
    try {
      const opened = await this.d.api.callTool(
        "terminal.open",
        { ...terminalTools.clampTerminalSize(this.term.cols, this.term.rows), ...(cwd ? { cwd } : {}) },
        { space: this.d.spaceId },
      );
      if (this.disposed) {
        void this.d.api
          .callTool("terminal.close", { terminalId: opened.terminalId }, { space: this.d.spaceId })
          .catch(() => {});
        return;
      }
      this.terminalId = opened.terminalId;
      this.status = "running";
      this.subscribe(opened.topic);
      this.d.onRestarted();
    } catch (e) {
      this.status = "failed";
      this.error = e instanceof Error ? e.message : String(e);
      this.term.write(`${DIM}${this.error}${PLAIN}\r\n${DIM}Press Enter to try again${PLAIN}\r\n`);
    }
    this.d.onChange();
  }

  private subscribe(topic: string): void {
    this.channel?.close();
    this.awaitingReplay = true;
    this.hydrated = false;
    this.echo.reset();
    this.dropGuess();
    const channel = this.d.stream.open(topic as Topic, {
      onEvent: (raw) => this.onEvent(raw),
      onBinary: () => undefined,
      onError: () => {
        // The server ended the subscription: nothing more would arrive. Attach again, or show the end if the
        // terminal is gone, rather than leave a screen that silently stops updating.
        if (this.channel !== channel) return;
        this.channel = null;
        this.hydrated = false;
        this.d.onChange();
        void this.resubscribe(topic);
      },
    });
    this.channel = channel;
    if (this.d.stream.currentStatus() === "open") this.sendSize();
  }

  /** Attaches again after the server ended the subscription, unless the terminal has ended meanwhile. */
  private async resubscribe(topic: string, attempt = 0): Promise<void> {
    const id = this.terminalId;
    if (this.disposed || !id || this.status !== "running") return;
    await new Promise((r) => setTimeout(r, Math.min(10_000, 500 * 2 ** attempt)));
    if (this.disposed || this.terminalId !== id || this.status !== "running" || this.channel) return;
    try {
      const listed = await this.d.api.callTool("terminal.list", {}, { space: this.d.spaceId });
      if (this.disposed || this.terminalId !== id || this.channel) return;
      if (!listed.items.find((t) => t.terminalId === id)?.running) {
        this.awaitingReplay = false;
        this.ended(null);
        return;
      }
      this.subscribe(topic);
    } catch {
      void this.resubscribe(topic, attempt + 1);
    }
  }

  private onEvent(raw: unknown): void {
    const parsed = terminalTools.terminalEvent.safeParse(raw);
    if (!parsed.success) return;
    if (parsed.data.type === "notice") {
      // Once per burst: every refused keystroke would otherwise bring its own toast.
      if (Date.now() - this.noticeAt > 5000)
        toast({ title: "The terminal didn't take that", body: parsed.data.message, tone: "error" });
      this.noticeAt = Date.now();
      return;
    }
    if (parsed.data.type === "state") {
      if (
        parsed.data.writable === false ||
        this.shared?.controller !== parsed.data.session.controller ||
        (this.shared?.waiting && !parsed.data.session.waiting)
      )
        this.cancelPendingPaste();
      this.shared = parsed.data.session.jobId ? parsed.data.session : null;
      this.typing = parsed.data.typing ?? null;
      this.writable = parsed.data.writable ?? this.writable;
      if (
        !this.writable &&
        this.shared?.cols &&
        this.shared.rows &&
        (this.term.cols !== this.shared.cols || this.term.rows !== this.shared.rows)
      )
        this.term.resize(this.shared.cols, this.shared.rows);
      this.d.onChange();
      return;
    }
    if (parsed.data.type === "replay") {
      // The server's screen as it is now: start this one again from it. What follows continues exactly from it.
      this.awaitingReplay = false;
      this.echo.reset();
      this.dropGuess();
      this.decoder.decode();
      this.term.reset();
      this.term.write(bytesOf(parsed.data.data), () => {
        this.hydrated = true;
        this.d.onChange();
      });
      return;
    }
    if (parsed.data.type === "output") {
      if (this.awaitingReplay) return;
      const bytes = bytesOf(parsed.data.data);
      const text = this.decoder.decode(bytes, { stream: true });
      this.echo.observeAuthoritative(text, this.safety());
      if (this.reconciler.pending) {
        this.reconciler.appendAuthoritative(text);
        if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
        this.reconcileTimer = setTimeout(() => this.reconcile(), RECONCILE_QUIET_MS);
        return;
      }
      this.term.write(bytes);
      return;
    }
    if (this.status === "exited" && this.exit) return;
    this.ended({ code: parsed.data.code, signal: parsed.data.signal });
  }

  private ended(exit: { code: number | null; signal: string | null } | null): void {
    this.status = "exited";
    this.exit = exit;
    const how =
      exit?.code !== null && exit?.code !== undefined
        ? `[Process exited with code ${exit.code}]`
        : exit?.signal
          ? `[Process exited with signal ${exit.signal}]`
          : "[The terminal ended]";
    const next = this.shared ? "Use Restart to run it again" : "Press Enter to restart";
    this.term.write(`\r\n${DIM}${how}${PLAIN}\r\n${DIM}${next}${PLAIN}\r\n`);
    this.d.onChange();
  }

  private onStream(status: string): void {
    if (status !== "open") this.cancelPendingPaste();
    if (status === "reconnecting") {
      // The stream puts the subscription back by itself and the server answers it with a fresh replay.
      this.awaitingReplay = true;
      this.hydrated = false;
      this.lost = true;
      this.echo.reset();
      this.dropGuess();
    }
    this.d.onChange();
    if (status !== "open" || !this.channel) return;
    this.sendSize();
    if (this.lost) this.checkAlive();
  }

  /** A flaky link can bring the stream back several times in a row; one check runs at a time, plus one more if asked. */
  private checkAlive(): void {
    if (!this.reattach.request()) return;
    void this.verify().finally(() => {
      if (this.reattach.settled()) this.checkAlive();
    });
  }

  /** After the stream comes back: the server may have dropped the terminal while it was away. */
  private async verify(): Promise<void> {
    const id = this.terminalId;
    if (!id || this.status !== "running") return;
    this.lost = false;
    try {
      const listed = await this.d.api.callTool("terminal.list", {}, { space: this.d.spaceId });
      const found = listed.items.find((t) => t.terminalId === id);
      if (this.terminalId === id && this.status === "running" && !found?.running) {
        this.channel?.close();
        this.channel = null;
        this.awaitingReplay = false;
        this.ended(null);
      }
    } catch {
      // Can't tell; keep the terminal as it is.
    }
  }

  private sendSize(cols = this.term.cols, rows = this.term.rows): void {
    if (this.shared && !this.writable) return;
    this.channel?.input({ resize: terminalTools.clampTerminalSize(cols, rows) });
  }

  /** Starts a new shell in this tab after the last one ended, in the folder it was last in. */
  async restart(): Promise<void> {
    if (this.status === "starting") return;
    if (this.shared && this.terminalId) {
      const opened = await this.d.api.callTool(
        "terminal.restart",
        { sessionId: this.terminalId },
        { space: this.d.spaceId },
      );
      this.terminalId = opened.sessionId;
      this.status = "running";
      this.exit = null;
      this.subscribe(opened.topic);
      this.d.onRestarted();
      return;
    }
    this.channel?.close();
    this.channel = null;
    this.exit = null;
    this.oscTitle = null;
    this.hydrated = false;
    this.echo.reset();
    this.dropGuess();
    this.term.reset();
    await this.start(this.cwd ?? undefined);
  }

  async control(take: boolean): Promise<void> {
    if (!this.terminalId) return;
    await this.d.api.callTool(
      "terminal.control",
      { sessionId: this.terminalId, take },
      { space: this.d.spaceId },
    );
  }

  async stop(): Promise<void> {
    if (!this.terminalId) return;
    await this.d.api.callTool("terminal.stop", { sessionId: this.terminalId }, { space: this.d.spaceId });
  }

  async copyOutput(): Promise<void> {
    const b = this.term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < b.length; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
    await writeClipboard(lines.join("\n").trimEnd());
  }

  /** Shows the terminal in `container`, sized to it, until the returned function puts it back. */
  mount(container: HTMLElement): () => void {
    container.append(this.el);
    this.shown = true;
    if (this.bell) {
      this.bell = false;
      this.d.onChange();
    }
    const refit = () => {
      if (container.clientWidth === 0 || container.clientHeight === 0) return;
      try {
        if (this.shared && !this.writable && this.shared.cols && this.shared.rows)
          this.term.resize(this.shared.cols, this.shared.rows);
        else this.fit.fit();
      } catch {
        // xterm isn't laid out yet; the next resize fits it.
      }
    };
    refit();
    this.useWebgl();
    // Drawn while parked off screen, the renderer paused; draw the screen again now it shows.
    requestAnimationFrame(() => {
      if (!this.shown) return;
      refit();
      this.term.refresh(0, this.term.rows - 1);
    });
    // A web font changes the cell size once it arrives.
    void document.fonts?.ready.then(() => {
      if (this.shown) refit();
    });
    this.observer = new ResizeObserver(refit);
    this.observer.observe(container);
    return () => {
      this.observer?.disconnect();
      this.observer = null;
      this.shown = false;
      this.cancelPendingPaste();
      this.releaseWebgl();
      if (this.el.parentElement === container) parking().append(this.el);
    };
  }

  focus(): void {
    this.term.focus();
  }

  /** Follows the page's theme. */
  retheme(): void {
    this.term.options.theme = terminalTheme();
  }

  cancelPendingPaste(): void {
    this.pasteFallback?.abort();
    this.pasteFallback = null;
  }

  private schedulePasteFallback(): void {
    this.cancelPendingPaste();
    const fallback = new AbortController();
    this.pasteFallback = fallback;
    // Some webviews and Ctrl+Shift+V bindings never dispatch a native paste event.
    setTimeout(async () => {
      if (fallback.signal.aborted) return;
      const pasted = await this.paste(fallback.signal);
      if (fallback.signal.aborted) return;
      this.pasteFallback = null;
      if (!pasted)
        toast({
          title: "Couldn't paste",
          body: this.privatePasteAvailable
            ? "Choose Paste privately in the terminal menu."
            : "The browser didn't provide clipboard text. Use your browser or system's Paste command.",
          tone: "error",
        });
    }, 150);
  }

  get privatePasteAvailable(): boolean {
    return Boolean(
      this.shown &&
        !this.disposed &&
        this.writable &&
        this.shared?.waiting &&
        this.shared.controller &&
        this.channel &&
        this.sync === "synced",
    );
  }

  async paste(signal?: AbortSignal): Promise<boolean> {
    if (this.disposed || !this.writable) return true;
    if (!navigator.clipboard?.readText) return false;
    // Menu reads can also resolve after a tab switch or the end of a handoff.
    if (!signal) {
      this.cancelPendingPaste();
      this.pasteFallback = new AbortController();
      signal = this.pasteFallback.signal;
    }
    try {
      const text = await navigator.clipboard.readText();
      if (signal.aborted || this.disposed || !this.writable) return true;
      if (!text) return false;
      this.term.paste(text);
      return true;
    } catch {
      return signal.aborted;
    } finally {
      if (this.pasteFallback?.signal === signal) this.pasteFallback = null;
    }
  }

  /** Ends the tab: the shell is closed on the server when it still runs. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPendingPaste();
    this.stopStatus();
    this.dropGuess();
    this.channel?.close();
    this.channel = null;
    const id = this.terminalId;
    if (id && this.status === "running" && !this.shared)
      void this.d.api
        .callTool("terminal.close", { terminalId: id }, { space: this.d.spaceId })
        .catch(() => {});
    this.observer?.disconnect();
    this.releaseWebgl();
    this.term.dispose();
    this.el.remove();
  }
}

/** `/home/sam/work` reads as `~/work`. */
export function shortPath(path: string): string {
  return path.replace(/^\/home\/[^/]+(?=\/|$)/, "~").replace(/^\/root(?=\/|$)/, "~");
}
