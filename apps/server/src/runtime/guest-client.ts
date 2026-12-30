import { timingSafeEqual } from "node:crypto";
import type { Duplex } from "node:stream";
import { ApiError, type ErrorCode } from "@turnpanel/api";
import {
  type ControlMessage,
  type DecodedFrame,
  encodeControl,
  encodeData,
  FrameDecoder,
  type GuestError,
  MAX_DATA_PAYLOAD,
  PROTOCOL_VERSION,
} from "./guest-protocol.js";
import type {
  BrowserVideoParams,
  GuestAgentClient,
  GuestDataStream,
  GuestEvent,
  GuestFileEntry,
  GuestHello,
  GuestPort,
  GuestProcess,
  GuestStatus,
  HarnessInstallRecipe,
  LostRange,
  PackageRequest,
  PackageState,
  ProcessExit,
  ProcessInfo,
  ProcessOutput,
  StartProcessOptions,
  Unsubscribe,
} from "./types.js";

export interface GuestClientOptions {
  /** How long a request may wait for its response. */
  requestTimeoutMs?: number;
  /** How long a new connection may take to present its token. */
  authTimeoutMs?: number;
  /**
   * How long a connection may stay silent before it is taken for dead and dropped (0 turns this off). The agent
   * pushes `system.metrics` every 5 seconds, so a live one is never quiet this long; a dead one may never close.
   */
  idleTimeoutMs?: number;
  /** How long a request made while the agent is reconnecting waits for it before failing with space_offline. */
  reconnectWaitMs?: number;
  /**
   * How long a process's output stays open after the connection drops, waiting for the agent to redial so it can
   * be reattached (0 fails it at once). Longer than the runtime's wait before it restarts a VM whose agent stays
   * away (space-runtime.md section 3), so a restarted VM ends it with a clear "process gone" instead of a timeout.
   */
  reattachWaitMs?: number;
}

/** The guest caps one fs.read/fs.write at this many bytes (guest-agent.md section 2). */
const FILE_CHUNK = 512 * 1024;

const GUEST_ERROR_CODES: Record<string, ErrorCode> = {
  not_found: "not_found",
  forbidden: "forbidden",
  invalid_input: "invalid_input",
  not_implemented: "unavailable",
  busy: "unavailable",
};

function guestError(method: string, e: GuestError): ApiError {
  if (e.code === "not_implemented" && /unknown method/.test(e.message)) {
    // The space booted an older base image than this server expects (base-image.md §5).
    return new ApiError(
      "unavailable",
      `This space runs an older base image that can't do ${method} yet. Restart the space from its Runtime settings (or update its image there, if a newer one is offered) and try again.`,
      { method, guestCode: e.code },
    );
  }
  return new ApiError(GUEST_ERROR_CODES[e.code] ?? "internal", e.message, { method, guestCode: e.code });
}

function offline(): ApiError {
  return new ApiError(
    "space_offline",
    "The space is not connected right now. Wait for it to start, or restart it from its Runtime page.",
  );
}

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: unknown): void;
  timer: NodeJS.Timeout;
  progress?: { count: number; until: number; onProgress?: (count: number) => void };
  /** Runs inside the frame handler, before later frames are looked at. */
  onResult?: (result: never) => void;
}

/**
 * Output of one process. Data frames are queued as they arrive; the consumer's
 * `next()` acks the chunk it was given last (so an ack means "taken and
 * handled"), then hands out the next one.
 */
class Output implements ProcessOutput {
  readonly lost: LostRange[] = [];
  readonly exited: Promise<ProcessExit | null>;
  private resolveExit!: (e: ProcessExit | null) => void;

  private queue: { seq: number; bytes: Uint8Array }[] = [];
  private waiter: { resolve(r: IteratorResult<Uint8Array>): void; reject(e: unknown): void } | null = null;
  private received: number;
  private acked: number;
  /** Seq handed to the consumer and not yet acked. */
  private inHand = 0;
  private done = false;
  private failure: ApiError | null = null;
  private exitResolved = false;

  constructor(
    readonly procId: string,
    readonly role: "stdout" | "stderr",
    private currentStream: number,
    afterSeq: number,
    private sendAck: (stream: number, seq: number) => void,
  ) {
    this.received = afterSeq;
    this.acked = afterSeq;
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  get stream(): number {
    return this.currentStream;
  }

  get lastAckedSeq(): number {
    return this.acked;
  }

  /** The newest seq that reached the host, taken or still queued: a reattach replays after it. */
  get lastReceivedSeq(): number {
    return this.received;
  }

  /** Whether the process's exit is still to be reported, so the output is worth reattaching. */
  get pending(): boolean {
    return !this.exitResolved;
  }

  /** Continues on a new connection, where the agent replays everything after `lastReceivedSeq`. */
  rebind(stream: number, sendAck: (stream: number, seq: number) => void): void {
    this.currentStream = stream;
    this.sendAck = sendAck;
  }

  deliver(seq: number, bytes: Uint8Array): void {
    // A replay after a reattach can overlap what we already have.
    if (this.done || seq <= this.received) return;
    this.received = seq;
    this.queue.push({ seq, bytes });
    this.wake();
  }

  /** The process exited and the agent sent everything before the exit event. */
  finish(exit: ProcessExit): void {
    this.done = true;
    this.settleExit(exit);
    this.wake();
  }

  /** The process can't be read any more. Queued chunks can still be taken first. */
  fail(error: ApiError): void {
    this.settleExit(null);
    // A consumer that already stopped (or saw the end) has nothing to be told.
    if (this.done) return;
    this.done = true;
    this.failure = error;
    this.wake();
  }

  /** A newer attach took over this process's output. */
  detach(): void {
    this.done = true;
    this.settleExit(null);
    this.wake();
  }

  private settleExit(e: ProcessExit | null): void {
    if (this.exitResolved) return;
    this.exitResolved = true;
    this.resolveExit(e);
  }

  private ackInHand(): void {
    if (this.inHand === 0) return;
    this.acked = this.inHand;
    this.inHand = 0;
    this.sendAck(this.stream, this.acked);
  }

  private wake(): void {
    const w = this.waiter;
    if (!w) return;
    const item = this.queue.shift();
    if (item) {
      this.waiter = null;
      this.inHand = item.seq;
      w.resolve({ value: item.bytes, done: false });
    } else if (this.done) {
      this.waiter = null;
      if (this.failure) w.reject(this.failure);
      else w.resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return {
      next: () => {
        this.ackInHand();
        const item = this.queue.shift();
        if (item) {
          this.inHand = item.seq;
          return Promise.resolve({ value: item.bytes, done: false });
        }
        if (this.done) {
          return this.failure
            ? Promise.reject(this.failure)
            : Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve, reject) => {
          this.waiter = { resolve, reject };
        });
      },
      return: () => {
        // The consumer stopped reading. The exit can still be reported.
        this.ackInHand();
        this.done = true;
        this.queue = [];
        this.wake();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** A process's outputs waiting for the agent to come back after a dropped connection. */
interface Held {
  stdout?: Output;
  stderr?: Output;
}

/**
 * The host's end of the guest channel. One instance per space, kept for the
 * space's life: it is handed a socket each time the agent connects (`accept`)
 * and fails the requests that were in flight when that socket goes away, so
 * callers hold one stable object across reconnects. Process output outlives a
 * dropped connection: the agent keeps the process running and buffers its
 * output (guest-agent.md section 5), so the output waits for the next
 * connection and is reattached on it without a gap.
 */
export class GuestAgentConnection implements GuestAgentClient {
  private socket: Duplex | null = null;
  private _connected = false;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly outputs = new Map<number, Output>();
  private readonly dataStreams = new Map<number, DataStream>();
  private readonly eventHandlers = new Set<(e: GuestEvent) => void>();
  private readonly connectionHandlers = new Set<(c: boolean) => void>();
  private readonly requestTimeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly reconnectWaitMs: number;
  private readonly reattachWaitMs: number;
  private idleTimer: NodeJS.Timeout | null = null;
  /** When the current connection last carried anything. */
  private lastDataAt = 0;
  /** A request only waits for a reconnect: before the first connection the VM is still starting. */
  private everConnected = false;
  /** Outputs cut off by a dropped connection, by process, until they are reattached or given up on. */
  private readonly held = new Map<string, Held>();
  private holdTimer: NodeJS.Timeout | null = null;

  constructor(options: GuestClientOptions = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.transferTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
    this.reconnectWaitMs = options.reconnectWaitMs ?? 10_000;
    this.reattachWaitMs = options.reattachWaitMs ?? 60_000;
  }

  get connected(): boolean {
    return this._connected;
  }

  onConnection(handler: (connected: boolean) => void): Unsubscribe {
    this.connectionHandlers.add(handler);
    return () => this.connectionHandlers.delete(handler);
  }

  onEvent(handler: (e: GuestEvent) => void): Unsubscribe {
    this.eventHandlers.add(handler);
    return () => this.eventHandlers.delete(handler);
  }

  /**
   * Take a freshly accepted socket: read the agent's `auth` frame, check the
   * token and protocol, answer `res` id 0, then serve it. Only one connection
   * is served at a time (guest-agent.md section 2); another one is closed
   * without a reply. Rejects if authentication fails.
   */
  accept(socket: Duplex, token: string): Promise<void> {
    if (this.socket) {
      socket.destroy();
      return Promise.reject(
        new ApiError("conflict", "The guest agent is already connected; a second connection was closed."),
      );
    }
    this.socket = socket;
    const decoder = new FrameDecoder();
    let authenticated = false;

    return new Promise<void>((resolveAuth, rejectAuth) => {
      const fail = (error: ApiError) => {
        rejectAuth(error);
        socket.destroy();
      };
      const timer = setTimeout(
        () => fail(new ApiError("unavailable", "The guest agent did not authenticate in time.")),
        this.authTimeoutMs,
      );

      const handleFrames = (frames: DecodedFrame[]) => {
        for (const frame of frames) {
          if (socket !== this.socket) return;
          if (!authenticated) {
            clearTimeout(timer);
            const problem = checkAuth(frame, token);
            if (problem) {
              socket.write(
                encodeControl({ t: "res", id: 0, error: { code: "forbidden", message: problem } }),
                () => socket.destroy(),
              );
              rejectAuth(new ApiError("forbidden", problem));
              return;
            }
            authenticated = true;
            socket.write(encodeControl({ t: "res", id: 0, result: {} }));
            this._connected = true;
            this.everConnected = true;
            this.watchIdle(socket);
            this.emitConnection(true);
            if (this.held.size > 0) void this.reattachHeld(socket);
            resolveAuth();
            continue;
          }
          this.handleFrame(socket, frame);
        }
      };

      socket.on("data", (chunk: Buffer) => {
        if (socket === this.socket) {
          this.lastDataAt = Date.now();
          this.idleTimer?.refresh();
        }
        try {
          handleFrames(decoder.push(chunk));
        } catch (err) {
          fail(new ApiError("internal", `The guest agent broke the protocol: ${(err as Error).message}`));
        }
      });
      const closed = () => {
        clearTimeout(timer);
        if (!authenticated)
          rejectAuth(new ApiError("unavailable", "The guest agent disconnected before authenticating."));
        this.socketClosed(socket);
      };
      socket.on("close", closed);
      socket.on("error", () => {
        // 'close' follows; nothing else to do with the error itself.
      });
    });
  }

  /** Drop the current connection. The agent dials again by itself. */
  disconnect(): void {
    this.socket?.destroy();
  }

  /** Drops a connection that has gone quiet: the agent dials again, or the runtime restarts a VM that doesn't. */
  private watchIdle(socket: Duplex): void {
    if (this.idleTimeoutMs <= 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.lastDataAt = Date.now();
    this.idleTimer = setTimeout(() => {
      if (socket !== this.socket) return;
      // A server that was itself stalled (swapping, a long synchronous task) runs this late, before reading what the
      // agent sent meanwhile. One turn of the event loop reads it first.
      setImmediate(() => {
        if (socket !== this.socket) return;
        if (Date.now() - this.lastDataAt >= this.idleTimeoutMs) socket.destroy();
        else this.idleTimer?.refresh();
      });
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  /** Resolves true once the agent is connected again, false after `ms`. */
  private waitForConnection(ms: number): Promise<boolean> {
    if (this._connected) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, ms);
      const off = this.onConnection((up) => {
        if (!up) return;
        clearTimeout(timer);
        off();
        resolve(true);
      });
    });
  }

  private emitConnection(connected: boolean): void {
    for (const h of [...this.connectionHandlers]) h(connected);
  }

  private socketClosed(socket: Duplex): void {
    if (socket !== this.socket) return;
    this.socket = null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const wasConnected = this._connected;
    this._connected = false;
    const err = offline();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
    this.holdOutputs();
    for (const d of [...this.dataStreams.values()]) d.closed();
    this.dataStreams.clear();
    if (wasConnected) this.emitConnection(false);
  }

  /**
   * The agent keeps the processes running and their output buffered while it redials, so their outputs wait for
   * the next connection instead of failing. Their consumers see nothing but a pause.
   */
  private holdOutputs(): void {
    for (const o of this.outputs.values()) {
      if (!o.pending) continue;
      if (this.reattachWaitMs <= 0) {
        o.fail(offline());
        continue;
      }
      const entry = this.held.get(o.procId) ?? {};
      entry[o.role] = o;
      this.held.set(o.procId, entry);
    }
    this.outputs.clear();
    if (this.held.size === 0 || this.holdTimer) return;
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      for (const entry of this.held.values()) failHeld(entry);
      this.held.clear();
    }, this.reattachWaitMs);
    this.holdTimer.unref();
  }

  /** Picks each held process up again after the last chunk that reached the host (guest-agent.md section 2). */
  private async reattachHeld(socket: Duplex): Promise<void> {
    for (const [procId, entry] of [...this.held]) {
      if (socket !== this.socket) return;
      try {
        await this.request<ProcessInfo>(
          "proc.attach",
          {
            procId,
            afterSeq: entry.stdout?.lastReceivedSeq ?? 0,
            afterStderrSeq: entry.stderr?.lastReceivedSeq ?? 0,
          },
          {
            waited: true,
            // Rebound before later frames are read, so the replay that follows the answer lands in them.
            onResult: (info) => {
              if (this.held.get(procId) !== entry) return;
              this.held.delete(procId);
              const ack = this.sendAckOn(socket);
              for (const [o, stream] of [
                [entry.stdout, info.stream],
                [entry.stderr, info.stderrStream],
              ] as const) {
                if (!o) continue;
                if (stream === undefined) {
                  o.fail(offline());
                  continue;
                }
                this.outputs.get(stream)?.detach();
                o.rebind(stream, ack);
                this.outputs.set(stream, o);
              }
            },
          },
        );
      } catch {
        // Dropped again before the answer: the next connection tries again, within the same wait.
        if (socket !== this.socket) return;
        // The agent doesn't know the process: the VM was restarted under it, so its output is gone for good.
        if (this.held.get(procId) === entry) {
          this.held.delete(procId);
          failHeld(entry);
        }
      }
    }
    if (this.held.size === 0 && this.holdTimer) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
  }

  private handleFrame(socket: Duplex, frame: DecodedFrame): void {
    if (frame.kind === "data") {
      const raw = this.dataStreams.get(frame.stream);
      if (raw) raw.deliver(frame.bytes);
      else this.outputs.get(frame.stream)?.deliver(frame.seq, frame.bytes);
      return;
    }
    const m: ControlMessage = frame.message;
    switch (m.t) {
      case "res": {
        const p = this.pending.get(m.id);
        if (!p) return;
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) {
          p.reject(guestError(p.method, m.error));
          return;
        }
        try {
          p.onResult?.(m.result as never);
          p.resolve(m.result);
        } catch (err) {
          p.reject(err);
        }
        return;
      }
      case "evt":
        this.handleEvent(m.event, m.data);
        return;
      case "req":
        // The agent never needs anything from the host yet.
        socket.write(
          encodeControl({
            t: "res",
            id: m.id,
            error: { code: "not_implemented", message: `The host does not handle ${m.method}.` },
          }),
        );
        return;
      default:
        return;
    }
  }

  private handleEvent(event: string, data: unknown): void {
    if (event === "fs.progress") {
      const d = data as { id?: number; count?: number } | null;
      const p = d?.id !== undefined ? this.pending.get(d.id) : undefined;
      if (
        p?.progress &&
        typeof d?.count === "number" &&
        Number.isSafeInteger(d.count) &&
        d.count > p.progress.count &&
        Date.now() < p.progress.until
      ) {
        p.progress.count = d.count;
        p.timer.refresh();
        try {
          p.progress.onProgress?.(d.count);
        } catch (error) {
          this.pending.delete(d.id as number);
          clearTimeout(p.timer);
          p.reject(error);
        }
      }
      return;
    }
    if (event === "proc.exit") {
      const d = data as { procId: string; code: number | null; signal: string | null };
      for (const o of this.outputs.values()) {
        if (o.procId === d.procId) o.finish({ code: d.code, signal: d.signal });
      }
    } else if (event === "proc.lost") {
      const d = data as { procId: string; stream: number; fromSeq: number; toSeq: number };
      for (const o of this.outputs.values()) {
        if (o.procId === d.procId && o.stream === d.stream)
          o.lost.push({ fromSeq: d.fromSeq, toSeq: d.toSeq });
      }
    }
    const e = { event, data } as GuestEvent;
    for (const h of [...this.eventHandlers]) h(e);
  }

  private sendAckOn(socket: Duplex): (stream: number, seq: number) => void {
    // An output from an earlier connection must never ack on a later one:
    // stream ids mean different things there.
    return (stream, seq) => {
      if (socket === this.socket && this._connected) socket.write(encodeControl({ t: "ack", stream, seq }));
    };
  }

  private request<T>(
    method: string,
    params?: unknown,
    options: {
      onResult?: (result: T) => void;
      timeoutMs?: number;
      waited?: boolean;
      signal?: AbortSignal;
      transfer?: boolean;
      onProgress?: (count: number) => void;
    } = {},
  ): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    const socket = this.socket;
    if (!socket || !this._connected) {
      // The agent redials within seconds of a dropped connection; a request made in that gap waits for it, once.
      if (!this.everConnected || this.reconnectWaitMs <= 0 || options.waited)
        return Promise.reject(offline());
      return this.waitForConnection(this.reconnectWaitMs).then((up) =>
        up ? this.request(method, params, { ...options, waited: true }) : Promise.reject(offline()),
      );
    }
    const id = this.nextId++;
    // Older guests cannot report work. Give only file transfer calls a bounded grace period.
    const timeoutMs =
      options.timeoutMs ?? (options.transfer ? this.transferTimeoutMs : this.requestTimeoutMs);
    return new Promise<T>((resolve, reject) => {
      const signal = options.signal;
      const cleanup = () => signal?.removeEventListener("abort", abort);
      const abort = () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        reject(
          new ApiError(
            "unavailable",
            `The space did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds. Try again; if it keeps happening, restart the space.`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (value) => {
          cleanup();
          resolve(value as T);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        ...(options.transfer
          ? {
              progress: { count: 0, until: Date.now() + 540_000 - timeoutMs, onProgress: options.onProgress },
            }
          : {}),
        timer,
        ...(options.onResult ? { onResult: options.onResult as (r: never) => void } : {}),
      });
      signal?.addEventListener("abort", abort, { once: true });
      socket.write(
        encodeControl({ t: "req", id, method, ...(params === undefined ? {} : { params }) }),
        (err) => {
          if (!err) return;
          clearTimeout(timer);
          cleanup();
          this.pending.delete(id);
          reject(offline());
        },
      );
    });
  }

  private makeProcess(info: ProcessInfo, afterSeq: number, afterStderrSeq: number): GuestProcess {
    const socket = this.socket;
    if (!socket) throw offline();
    const open = (role: "stdout" | "stderr", stream: number, after: number): Output => {
      // A second attach to the same process replaces the first consumer.
      this.outputs.get(stream)?.detach();
      const output = new Output(info.procId, role, stream, after, this.sendAckOn(socket));
      this.outputs.set(stream, output);
      return output;
    };
    const output = open("stdout", info.stream, afterSeq);
    const errors = info.stderrStream === undefined ? null : open("stderr", info.stderrStream, afterStderrSeq);
    return { procId: info.procId, stream: info.stream, pid: info.pid, output, errors, exited: output.exited };
  }

  // -- system and users ---------------------------------------------------

  hello(): Promise<GuestHello> {
    return this.request("system.hello");
  }
  status(): Promise<GuestStatus> {
    return this.request("system.status");
  }
  async shutdown(graceSeconds: number): Promise<void> {
    await this.request("system.shutdown", { graceSeconds });
  }
  clock(now: Date): Promise<{ applied: boolean }> {
    return this.request("system.clock", { now: now.toISOString() });
  }
  async sync(): Promise<void> {
    await this.request("fs.sync");
  }
  freeze(input: { path: string; seconds: number }): Promise<{ frozen: boolean; until: string }> {
    return this.request("fs.freeze", input);
  }
  async thaw(path: string): Promise<void> {
    await this.request("fs.thaw", { path });
  }
  async ensureUser(input: { user: string; uid: number; displayName: string }): Promise<void> {
    await this.request("users.ensure", input);
  }
  async removeUser(input: { user: string; keepHome: boolean }): Promise<void> {
    await this.request("users.remove", input);
  }

  // -- processes ----------------------------------------------------------

  async startProcess(options: StartProcessOptions): Promise<GuestProcess> {
    let proc: GuestProcess | undefined;
    await this.request<ProcessInfo>("proc.start", options, {
      onResult: (info) => {
        proc = this.makeProcess(info, 0, 0);
      },
    });
    if (!proc) throw offline();
    return proc;
  }

  async attach(procId: string, afterSeq: number, afterStderrSeq = 0): Promise<GuestProcess> {
    let proc: GuestProcess | undefined;
    await this.request<ProcessInfo>(
      "proc.attach",
      { procId, afterSeq, afterStderrSeq },
      {
        onResult: (info) => {
          proc = this.makeProcess(info, afterSeq, afterStderrSeq);
        },
      },
    );
    if (!proc) throw offline();
    return proc;
  }

  listProcesses(): Promise<ProcessInfo[]> {
    return this.request("proc.list");
  }

  async input(procId: string, data: Uint8Array | string, opts: { eof?: boolean } = {}): Promise<void> {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    await this.request("proc.input", { procId, bytes: bytes.toString("base64"), eof: opts.eof === true });
  }
  async resize(procId: string, cols: number, rows: number): Promise<void> {
    await this.request("proc.resize", { procId, cols, rows });
  }
  async signal(procId: string, signal: string): Promise<void> {
    await this.request("proc.signal", { procId, signal });
  }

  // -- files --------------------------------------------------------------

  readonly fs: GuestAgentClient["fs"] = {
    publish: async (user, from, to, exclusive) => {
      await this.request("fs.publish", { user, from, to, exclusive });
    },
    free: async (user, path) => {
      const result = await this.request<{ free: number }>("fs.free", { user, path });
      return result.free;
    },
    list: (user, path) => this.request<GuestFileEntry[]>("fs.list", { user, path }),
    stat: (user, path, follow) => this.request<GuestFileEntry>("fs.stat", { user, path, follow }),
    read: async (user, path, opts = {}) => {
      const r = await this.request<{ bytes: string; eof: boolean }>("fs.read", {
        user,
        path,
        offset: opts.offset ?? 0,
        length: opts.length ?? 0,
      });
      return { bytes: new Uint8Array(Buffer.from(r.bytes ?? "", "base64")), eof: r.eof };
    },
    readFile: async (user, path, opts = {}) => {
      const max = opts.maxBytes ?? 64 * 1024 * 1024;
      const parts: Uint8Array[] = [];
      let offset = 0;
      for (;;) {
        const { bytes, eof } = await this.fs.read(user, path, { offset, length: FILE_CHUNK });
        parts.push(bytes);
        offset += bytes.length;
        if (offset > max) {
          throw new ApiError(
            "quota_exceeded",
            `The file is larger than ${max} bytes. Read it in parts instead.`,
          );
        }
        if (eof || bytes.length === 0) return Buffer.concat(parts);
      }
    },
    write: async (user, path, bytes, opts = {}) => {
      let offset = 0;
      do {
        const piece = bytes.subarray(offset, offset + FILE_CHUNK);
        await this.request("fs.write", {
          user,
          path,
          bytes: Buffer.from(piece).toString("base64"),
          offset: offset + (opts.offset ?? 0),
          ...(opts.mode === undefined ? {} : { mode: opts.mode }),
          ...(opts.makeDirs ? { makeDirs: true } : {}),
          ...(opts.exclusive && offset === 0 ? { exclusive: true } : {}),
        });
        offset += piece.length;
      } while (offset < bytes.length);
    },
    delete: async (user, path, opts = {}) => {
      await this.request("fs.delete", { user, path, recursive: opts.recursive === true });
    },
    mkdir: async (user, path) => {
      await this.request("fs.mkdir", { user, path });
    },
    copy: async (user, from, to) => {
      await this.request("fs.copy", { user, from, to });
    },
    rename: async (user, from, to) => {
      await this.request("fs.rename", { user, from, to });
    },
    writeSecret: async (input) => {
      await this.request("fs.writeSecret", {
        user: input.user,
        path: input.path,
        bytes: Buffer.from(input.bytes).toString("base64"),
        mode: input.mode ?? 0o600,
        removeWith: input.removeWith,
      });
    },
  };

  // -- folders as a tar (fs.pack, fs.unpack) -------------------------------

  readonly pack: GuestAgentClient["pack"] = {
    measure: (opts) =>
      this.request<{ files: number; bytes: number; rebuildableBytes: number; links: number }>(
        "fs.pack",
        {
          root: opts.root,
          exclude: opts.exclude,
          leaveOutRebuildable: opts.leaveOutRebuildable,
          measure: true,
        },
        { transfer: true },
      ),
    read: (opts, signal) => {
      const client = this;
      return (async function* () {
        signal?.throwIfAborted();
        const { packId } = await client.request<{ packId: string }>(
          "fs.pack",
          {
            root: opts.root,
            exclude: opts.exclude,
            leaveOutRebuildable: opts.leaveOutRebuildable,
          },
          { signal },
        );
        let finished = false;
        try {
          for (;;) {
            const r = await client.request<{ bytes?: string; eof: boolean }>(
              "fs.pack",
              { packId },
              { transfer: true, signal },
            );
            const bytes = Buffer.from(r.bytes ?? "", "base64");
            if (bytes.length > 0) yield bytes;
            if (r.eof) {
              finished = true;
              return;
            }
          }
        } finally {
          if (!finished)
            await client
              .request("fs.pack", { packId, cancel: true }, { timeoutMs: 3000, waited: true })
              .catch(() => undefined);
        }
      })();
    },
    write: async (root, pieces, signal, onProgress) => {
      signal?.throwIfAborted();
      const { unpackId } = await this.request<{ unpackId: string }>("fs.unpack", { root }, { signal });
      let finished = false;
      try {
        // Full pieces can be encoded in place. Smaller pieces go into owned
        // storage once because the producer may reuse its array on next().
        let tail: Buffer | undefined;
        let used = 0;
        for await (const piece of pieces) {
          let offset = 0;
          while (offset < piece.length) {
            let chunk: Buffer;
            if (!used && piece.length - offset >= FILE_CHUNK) {
              chunk = Buffer.from(piece.buffer, piece.byteOffset + offset, FILE_CHUNK);
              offset += FILE_CHUNK;
            } else {
              tail ??= Buffer.alloc(FILE_CHUNK);
              const n = Math.min(FILE_CHUNK - used, piece.length - offset);
              tail.set(piece.subarray(offset, offset + n), used);
              used += n;
              offset += n;
              if (used < FILE_CHUNK) break;
              chunk = tail;
              used = 0;
            }
            await this.request(
              "fs.unpack",
              { unpackId, bytes: chunk.toString("base64"), eof: false },
              { transfer: true, signal, onProgress },
            );
          }
        }
        const counts = await this.request<{ files: number; dirs: number; links: number }>(
          "fs.unpack",
          {
            unpackId,
            bytes: tail?.toString("base64", 0, used) ?? "",
            eof: true,
          },
          { transfer: true, signal, onProgress },
        );
        finished = true;
        return counts;
      } finally {
        if (!finished)
          await this.request(
            "fs.unpack",
            { unpackId, cancel: true },
            { timeoutMs: 3000, waited: true },
          ).catch(() => undefined);
      }
    },
  };

  // -- root's file operations (fs.exists, fs.move, fs.remove) -------------

  readonly rootFs: GuestAgentClient["rootFs"] = {
    exists: async (path) => (await this.request<{ exists: boolean }>("fs.exists", { path })).exists,
    move: async (from, to) => {
      await this.request("fs.move", { from, to });
    },
    remove: async (path) => {
      await this.request("fs.remove", { path });
    },
  };

  // -- the agent browser --------------------------------------------------

  private openDataStream(id: number): GuestDataStream {
    const socket = this.socket;
    if (!socket) throw offline();
    this.dataStreams.get(id)?.closed();
    const stream: DataStream = new DataStream(
      id,
      (bytes) => {
        if (socket !== this.socket || !this._connected) return;
        // A frame carries at most MAX_DATA_PAYLOAD bytes, so a big write becomes several.
        let at = 0;
        do {
          const piece = bytes.subarray(at, at + MAX_DATA_PAYLOAD);
          socket.write(encodeData(id, stream.nextSeq(), piece));
          at += piece.length;
        } while (at < bytes.length);
      },
      () => {
        if (this.dataStreams.get(id) === stream) this.dataStreams.delete(id);
      },
    );
    this.dataStreams.set(id, stream);
    return stream;
  }

  readonly browser: GuestAgentClient["browser"] = {
    start: async (opts = {}) => {
      let cdp: GuestDataStream | undefined;
      const result = await this.request<{ cdpStream: number; width: number; height: number }>(
        "browser.start",
        opts.proxy ? { proxy: opts.proxy } : {},
        {
          // The browser takes a few seconds the first time (the display, Chromium's own start).
          timeoutMs: 60_000,
          // Registered before later frames are read, so the first DevTools bytes are not lost.
          onResult: (r) => {
            cdp = this.openDataStream(r.cdpStream);
          },
        },
      );
      if (!cdp) throw offline();
      return { cdp, width: result.width, height: result.height };
    },
    stop: async () => {
      await this.request("browser.stop");
    },
    video: async (params: BrowserVideoParams) => {
      if (!params.on) {
        await this.request("browser.video", { on: false });
        return null;
      }
      let stream: GuestDataStream | undefined;
      await this.request<{ videoStream: number }>("browser.video", params, {
        onResult: (r) => {
          const existing = this.dataStreams.get(r.videoStream);
          stream = existing ?? this.openDataStream(r.videoStream);
        },
      });
      return stream ?? null;
    },
  };

  // -- ports and environment ---------------------------------------------

  async probePort(port: number): Promise<boolean> {
    const result = await this.request<{ reachable: boolean }>("ports.probe", { port }, { timeoutMs: 3000 });
    return result.reachable;
  }

  listPorts(): Promise<GuestPort[]> {
    return this.request("ports.list");
  }

  async installHarness(recipe: HarnessInstallRecipe): Promise<GuestProcess> {
    let proc: GuestProcess | undefined;
    await this.request<ProcessInfo>("harness.install", recipe, {
      // npm downloads the harness and its dependencies; it is the slow call.
      timeoutMs: 120_000,
      onResult: (info) => {
        proc = this.makeProcess(info, 0, 0);
      },
    });
    if (!proc) throw offline();
    return proc;
  }

  importProfile(user: string): Promise<"missing" | "existing" | "claimed" | "imported"> {
    return this.request("desktop.importProfile", { user }, { timeoutMs: 250000 });
  }
  packages(request: PackageRequest): Promise<PackageState> {
    return this.request("env.packages", request, { timeoutMs: 250_000 });
  }

  async applyEnvironment(packages: string[]): Promise<GuestProcess> {
    let proc: GuestProcess | undefined;
    await this.request<ProcessInfo>(
      "env.apply",
      { packages },
      {
        // Installing packages downloads them; it is the slow call.
        timeoutMs: 120_000,
        onResult: (info) => {
          proc = this.makeProcess(info, 0, 0);
        },
      },
    );
    if (!proc) throw offline();
    return proc;
  }
}

/** One raw stream (see GuestDataStream). */
class DataStream implements GuestDataStream {
  private readonly dataHandlers = new Set<(b: Uint8Array) => void>();
  private readonly closeHandlers = new Set<() => void>();
  private seq = 0;
  private done = false;

  constructor(
    readonly id: number,
    private readonly send: (bytes: Uint8Array) => void,
    private readonly onRelease: () => void,
  ) {}

  nextSeq(): number {
    return ++this.seq;
  }
  deliver(bytes: Uint8Array): void {
    for (const h of [...this.dataHandlers]) h(bytes);
  }
  closed(): void {
    if (this.done) return;
    this.done = true;
    for (const h of [...this.closeHandlers]) h();
  }
  onData(handler: (b: Uint8Array) => void): Unsubscribe {
    this.dataHandlers.add(handler);
    return () => this.dataHandlers.delete(handler);
  }
  onClose(handler: () => void): Unsubscribe {
    if (this.done) queueMicrotask(handler);
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }
  write(bytes: Uint8Array): void {
    if (!this.done) this.send(bytes);
  }
  release(): void {
    this.dataHandlers.clear();
    this.onRelease();
    this.closed();
  }
}

function failHeld(entry: Held): void {
  const err = offline();
  entry.stdout?.fail(err);
  entry.stderr?.fail(err);
}

function checkAuth(frame: DecodedFrame, token: string): string | null {
  if (frame.kind !== "control" || frame.message.t !== "auth") {
    return "The first frame must be an auth frame.";
  }
  const expected = Buffer.from(token, "utf8");
  const given = Buffer.from(frame.message.token ?? "", "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return "The guest agent's token is not the one issued for this boot.";
  }
  if (frame.message.protocol !== PROTOCOL_VERSION) {
    return `The guest agent speaks protocol ${String(frame.message.protocol)}; this server supports ${PROTOCOL_VERSION}. Update the base image.`;
  }
  return null;
}
