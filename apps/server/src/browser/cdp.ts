import { ApiError } from "@turnpanel/api";

/**
 * One DevTools connection. Chromium's `--remote-debugging-pipe` speaks JSON messages each ended by
 * a NUL byte, in both directions; the guest agent relays those bytes untouched (guest-agent.md
 * section 3), and the Super Space gets the same bytes from its own child process. So one client
 * serves both.
 */
export interface CdpTransport {
  /** One JSON message, without the terminator. */
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

/** Cuts a byte stream into NUL-terminated messages, however the bytes arrive. */
export class NulFramer {
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  /** The most one message may reach, so a confused peer cannot make us buffer without limit. */
  constructor(private readonly maxBytes = 256 * 1024 * 1024) {}

  push(chunk: Uint8Array): string[] {
    const out: string[] = [];
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end < 0) break;
      const part = Buffer.from(chunk.subarray(start, end));
      out.push(Buffer.concat([...this.pending, part]).toString("utf8"));
      this.pending = [];
      this.pendingBytes = 0;
      start = end + 1;
    }
    if (start < chunk.length) {
      this.pending.push(Buffer.from(chunk.subarray(start)));
      this.pendingBytes += chunk.length - start;
      if (this.pendingBytes > this.maxBytes) {
        this.pending = [];
        this.pendingBytes = 0;
        throw new ApiError("internal", "The browser sent a DevTools message that is too large.");
      }
    }
    return out;
  }
}

export function frameCdp(message: string): Buffer {
  return Buffer.concat([Buffer.from(message, "utf8"), Buffer.from([0])]);
}

export class CdpError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
    this.name = "CdpError";
  }
}

type EventHandler = (params: Record<string, unknown>, sessionId: string | undefined, method: string) => void;

interface Pending {
  method: string;
  resolve(v: unknown): void;
  reject(e: unknown): void;
  timer: NodeJS.Timeout;
}

export class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly handlers = new Map<string, Set<EventHandler>>();
  private readonly closeHandlers = new Set<() => void>();
  private _closed = false;

  constructor(
    private readonly transport: CdpTransport,
    private readonly defaultTimeoutMs = 30_000,
  ) {
    transport.onMessage((m) => this.receive(m));
    transport.onClose(() => this.shutdown());
  }

  get closed(): boolean {
    return this._closed;
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<T> {
    if (this._closed) return Promise.reject(gone());
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new ApiError(
            "unavailable",
            `The browser did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds. The page may be stuck on a dialog or busy; try again.`,
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.transport.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Listens for one event name, or `*` for all of them. */
  on(method: string, handler: EventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  /** Resolves with the first matching event, or rejects after the timeout. */
  waitFor(
    method: string,
    opts: { sessionId?: string; timeoutMs: number; match?: (p: Record<string, unknown>) => boolean },
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new ApiError("unavailable", `Timed out waiting for ${method} from the browser.`));
      }, opts.timeoutMs);
      const off = this.on(method, (params, sid) => {
        if (opts.sessionId && sid !== opts.sessionId) return;
        if (opts.match && !opts.match(params)) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  onClose(handler: () => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  close(): void {
    this.transport.close();
    this.shutdown();
  }

  private shutdown(): void {
    if (this._closed) return;
    this._closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(gone());
      this.pending.delete(id);
    }
    for (const h of [...this.closeHandlers]) h();
  }

  private receive(raw: string): void {
    let m: {
      id?: number;
      result?: unknown;
      error?: { code: number; message: string };
      method?: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof m.id === "number") {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new CdpError(p.method, m.error.code, m.error.message));
      else p.resolve(m.result ?? {});
      return;
    }
    if (m.method) {
      const params = m.params ?? {};
      for (const key of [m.method, "*"]) {
        for (const h of [...(this.handlers.get(key) ?? [])]) {
          try {
            h(params, m.sessionId, m.method as string);
          } catch {
            // One broken listener must not stop the others or the read loop.
          }
        }
      }
    }
  }
}

function gone(): ApiError {
  return new ApiError(
    "unavailable",
    "The browser is not running. It starts again by itself on the next browser tool call.",
  );
}
