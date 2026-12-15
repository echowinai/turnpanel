import type { ClientFrame, ServerFrame, Topic } from "@turnpanel/api";

/** The part of a WebSocket the client uses, so tests can drive it with a fake. */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(): void;
  /** Binary messages (voice audio) must arrive as ArrayBuffers. */
  binaryType?: string;
}
export type SocketFactory = (url: string) => SocketLike;

export type StreamStatus = "idle" | "connecting" | "open" | "reconnecting";

export interface StreamOptions {
  url?: string;
  /** Defaults to the browser's WebSocket. */
  socket?: SocketFactory;
  /** Reconnect delay is `min(maxMs, baseMs * 2^attempt)`, then spread by up to `jitter` of itself. */
  backoff?: { baseMs: number; maxMs: number; jitter: number };
  random?: () => number;
  /** A subscription the server ended or refused (a lost right, a bad topic). */
  onSubscriptionError?: (topic: Topic, code: string, message: string) => void;
  onStatus?: (status: StreamStatus) => void;
  /**
   * While open, a ping goes out every `intervalMs`; a socket with no answer `timeoutMs` after one is taken for dead
   * and replaced (it can die without closing: a sleeping laptop, a proxy's idle timeout). `false` turns it off.
   */
  heartbeat?: { intervalMs: number; timeoutMs: number } | false;
}

interface Subscription {
  id: string;
  topic: Topic;
  /** The highest sequence number seen, or the one the caller asked to start after. */
  lastSeq: number | undefined;
  onEvent: (event: unknown) => void;
  /** Set for topics that carry binary frames. Gets every binary message; the handler picks out its own by the id inside. */
  onBinary?: (data: Uint8Array, subId: string) => void;
  /** The server ended or refused this subscription. */
  onError?: (code: string, message: string) => void;
}

/** A subscription that can also send: JSON `input` frames and binary messages up the same socket (api.md section 4). */
export interface Channel {
  /** The id the server addresses this subscription by; binary frames carry it. */
  readonly id: string;
  input(input: unknown): void;
  sendBinary(data: Uint8Array): void;
  close(): void;
}

const OPEN = 1;
const DEFAULT_BACKOFF = { baseMs: 500, maxMs: 15_000, jitter: 0.3 };
const DEFAULT_HEARTBEAT = { intervalMs: 20_000, timeoutMs: 10_000 };

function defaultUrl(): string {
  const { protocol, host } = window.location;
  return `${protocol === "https:" ? "wss:" : "ws:"}//${host}/api/v1/stream`;
}

/** Only job topics are resumable (api.md §4); every other topic restarts from "now". */
const isResumable = (topic: Topic) => topic.startsWith("job:");

function seqOf(event: unknown): number | undefined {
  if (typeof event === "object" && event !== null && "seq" in event) {
    const seq = (event as { seq: unknown }).seq;
    if (typeof seq === "number" && Number.isInteger(seq)) return seq;
  }
  return undefined;
}

/**
 * One WebSocket for the whole page, multiplexing subscriptions (api.md §4). It connects when
 * the first subscription arrives, reconnects with backoff when the socket drops, and puts every
 * subscription back on the new socket, resuming job topics after the last event it saw.
 */
export class StreamClient {
  private socket: SocketLike | null = null;
  private subs = new Map<string, Subscription>();
  private nextId = 1;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private status: StreamStatus = "idle";
  private readonly options: StreamOptions;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  /** When the last ping went out still unanswered, or undefined when every ping has its answer. */
  private pingSentAt: number | undefined;
  private lastPingAt = 0;

  constructor(options: StreamOptions = {}) {
    this.options = options;
  }

  /** Calls `onEvent` for each event on `topic`. `afterSeq` is where a job topic starts. Returns the unsubscribe. */
  subscribe(topic: Topic, afterSeq: number | undefined, onEvent: (event: unknown) => void): () => void {
    const sub: Subscription = { id: `s${this.nextId++}`, topic, lastSeq: afterSeq, onEvent };
    this.subs.set(sub.id, sub);
    if (!this.socket && this.timer === undefined) this.connect();
    else if (this.socket?.readyState === OPEN) this.sendSub(sub);
    return () => this.unsubscribe(sub.id);
  }

  /**
   * Like `subscribe`, for topics that take input and carry binary frames (`voice:<sessionId>`). Input sent before the
   * socket is open is dropped: a caller waits for its first event, which the server sends on subscribing.
   */
  open(
    topic: Topic,
    handlers: {
      onEvent: (event: unknown) => void;
      onBinary: (data: Uint8Array, subId: string) => void;
      /** The server ended or refused the subscription; nothing more arrives on it. */
      onError?: (code: string, message: string) => void;
    },
  ): Channel {
    const sub: Subscription = {
      id: `s${this.nextId++}`,
      topic,
      lastSeq: undefined,
      onEvent: handlers.onEvent,
      onBinary: handlers.onBinary,
      ...(handlers.onError ? { onError: handlers.onError } : {}),
    };
    this.subs.set(sub.id, sub);
    if (!this.socket && this.timer === undefined) this.connect();
    else if (this.socket?.readyState === OPEN) this.sendSub(sub);
    return {
      id: sub.id,
      input: (input) => {
        // Dropped until the socket is open (a caller waits for its first event or the open status).
        if (this.subs.has(sub.id) && this.socket?.readyState === OPEN)
          this.send({ op: "input", sub: sub.id, input });
      },
      sendBinary: (data) => {
        if (this.subs.has(sub.id) && this.socket?.readyState === OPEN) this.socket.send(data);
      },
      close: () => this.unsubscribe(sub.id),
    };
  }

  /**
   * Drops the socket and connects again now, putting every subscription back (job topics resume after the last
   * event seen). For a page back from the background: a phone may have let the socket die without closing it, so
   * nothing would arrive until it timed out.
   */
  reconnect(): void {
    if (this.subs.size === 0) return;
    this.stopHeartbeat();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
    }
    // Read as a reconnect, so what refetches after one (the job lists) does.
    this.attempt = Math.max(this.attempt, 1);
    this.connect();
  }

  /** Ends every subscription and closes the socket. */
  close(): void {
    this.subs.clear();
    this.teardown();
  }

  private unsubscribe(id: string): void {
    if (!this.subs.delete(id)) return;
    if (this.socket?.readyState === OPEN) this.send({ op: "unsub", id });
    if (this.subs.size === 0) this.teardown();
  }

  private teardown(): void {
    this.stopHeartbeat();
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.attempt = 0;
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      socket.close();
    }
    this.setStatus("idle");
  }

  private connect(): void {
    this.timer = undefined;
    const url = this.options.url ?? defaultUrl();
    const socket = this.options.socket ? this.options.socket(url) : (new WebSocket(url) as SocketLike);
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    this.setStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    socket.onopen = () => {
      this.attempt = 0;
      this.setStatus("open");
      for (const sub of this.subs.values()) this.sendSub(sub);
      this.startHeartbeat();
    };
    socket.onmessage = (ev) => {
      // Anything from the server shows the socket is alive.
      this.pingSentAt = undefined;
      this.receive(ev.data);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopHeartbeat();
      this.scheduleReconnect();
    };
    // A failed socket always closes next; reconnecting is handled there.
    socket.onerror = () => {};
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const beat = this.options.heartbeat ?? DEFAULT_HEARTBEAT;
    if (!beat) return;
    this.lastPingAt = Date.now();
    // A background tab's timers may run late; the check is against the ping's own send time, so a late tick never
    // mistakes a live socket for a dead one.
    this.heartbeat = setInterval(
      () => {
        if (this.socket?.readyState !== OPEN) return;
        const now = Date.now();
        if (this.pingSentAt !== undefined) {
          if (now - this.pingSentAt >= beat.timeoutMs) this.reconnect();
          return;
        }
        if (now - this.lastPingAt < beat.intervalMs) return;
        this.pingSentAt = now;
        this.lastPingAt = now;
        this.send({ op: "ping" });
      },
      Math.min(beat.intervalMs, beat.timeoutMs),
    );
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.pingSentAt = undefined;
  }

  private scheduleReconnect(): void {
    if (this.subs.size === 0) {
      this.setStatus("idle");
      return;
    }
    const { baseMs, maxMs, jitter } = this.options.backoff ?? DEFAULT_BACKOFF;
    const base = Math.min(maxMs, baseMs * 2 ** this.attempt);
    const delay = base + base * jitter * (this.options.random ?? Math.random)();
    this.attempt += 1;
    this.setStatus("reconnecting");
    this.timer = setTimeout(() => this.connect(), delay);
  }

  private sendSub(sub: Subscription): void {
    const frame: ClientFrame = { op: "sub", id: sub.id, topic: sub.topic };
    if (isResumable(sub.topic) && sub.lastSeq !== undefined) frame.afterSeq = sub.lastSeq;
    this.send(frame);
  }

  private send(frame: ClientFrame): void {
    this.socket?.send(JSON.stringify(frame));
  }

  private receive(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(data);
      for (const sub of this.subs.values()) sub.onBinary?.(bytes, sub.id);
      return;
    }
    if (typeof data !== "string") return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(data) as ServerFrame;
    } catch {
      return;
    }
    if (frame.op === "pong") return;
    const sub = this.subs.get(frame.sub);
    if (!sub) return;
    if (frame.op === "event") {
      const seq = seqOf(frame.event);
      if (seq !== undefined && (sub.lastSeq === undefined || seq > sub.lastSeq)) sub.lastSeq = seq;
      sub.onEvent(frame.event);
    } else if (frame.op === "error") {
      // The server ended this subscription; don't bring it back on reconnect.
      this.subs.delete(sub.id);
      sub.onError?.(frame.code, frame.message);
      this.options.onSubscriptionError?.(sub.topic, frame.code, frame.message);
      if (this.subs.size === 0) this.teardown();
    }
  }

  private setStatus(status: StreamStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.options.onStatus?.(status);
    for (const listener of this.statusListeners) listener(status);
  }

  private readonly statusListeners = new Set<(status: StreamStatus) => void>();

  /** The connection's state now, for a first render. */
  currentStatus(): StreamStatus {
    return this.status;
  }

  /** Calls `listener` whenever the connection changes state (the title bar's "Syncing" mark). Returns the stop function. */
  onStatusChange(listener: (status: StreamStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }
}
