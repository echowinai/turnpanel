import { endProcess, isObject, type Json, JsonlReader, StderrTail, str, withTimeout } from "../streams.js";
import type { HarnessProcess, ProcessLauncher } from "../types.js";

/** `codex app-server`, without Codex's own update check and analytics: they are not the space's business. */
export const CODEX_APP_SERVER_ARGS = [
  "app-server",
  "-c",
  "check_for_update_on_startup=false",
  "-c",
  "analytics.enabled=false",
  "-c",
  "feedback.enabled=false",
] as const;

/** What TurnPanel says it is in Codex's `initialize`. */
export const CODEX_CLIENT_INFO = { name: "turnpanel", title: "TurnPanel", version: "2.0.0" } as const;

/** A JSON-RPC error answer from `codex app-server`, with its own message. */
export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly code: number | undefined,
  ) {
    super(message);
    this.name = "CodexRpcError";
  }
}

export type RequestId = string | number;

export interface RpcHandlers {
  /** A notification: a method and params, no id. */
  notification(method: string, params: Json): void;
  /** A request from the server. The handler answers through `respond` or `respondError`. */
  serverRequest(id: RequestId, method: string, params: Json): void;
  /** A line that wasn't a JSON-RPC message. */
  unreadable(line: string): void;
  /** The server's output ended. */
  ended(error?: Error): void;
}

interface Pending {
  method: string;
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/**
 * The JSON-RPC peer `codex app-server` speaks over stdio: one JSON message per line, in the "lite"
 * form without a `jsonrpc` field. Client requests are matched to responses by id; server requests
 * (approvals, questions) are handed to the adapter, which answers them later by id.
 */
export class CodexRpc {
  private readonly pending = new Map<string, Pending>();
  private nextId = 1;
  private ended = false;

  constructor(
    private readonly process: HarnessProcess,
    private readonly handlers: RpcHandlers,
  ) {
    void this.read();
  }

  private async read(): Promise<void> {
    const reader = new JsonlReader();
    try {
      for await (const chunk of this.process.stdout) {
        for (const line of reader.push(chunk)) this.handle(line);
      }
      for (const line of reader.end()) this.handle(line);
    } catch (err) {
      this.finish(err instanceof Error ? err : new Error("Reading Codex's output failed."));
      return;
    }
    this.finish();
  }

  private handle(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.handlers.unreadable(line.slice(0, 200));
      return;
    }
    if (!isObject(message)) {
      this.handlers.unreadable(line.slice(0, 200));
      return;
    }
    const method = str(message, "method");
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    if (method && hasId) {
      this.handlers.serverRequest(id, method, isObject(message.params) ? message.params : {});
      return;
    }
    if (method) {
      this.handlers.notification(method, isObject(message.params) ? message.params : {});
      return;
    }
    if (hasId) {
      const waiter = this.pending.get(String(id));
      if (!waiter) return;
      this.pending.delete(String(id));
      if (isObject(message.error)) {
        waiter.reject(
          new CodexRpcError(
            waiter.method,
            str(message.error, "message") ?? "Codex refused the request.",
            typeof message.error.code === "number" ? message.error.code : undefined,
          ),
        );
      } else {
        waiter.resolve(message.result);
      }
      return;
    }
    this.handlers.unreadable(line.slice(0, 200));
  }

  private finish(error?: Error): void {
    this.ended = true;
    for (const [, waiter] of this.pending) {
      waiter.reject(error ?? new Error("Codex stopped before it answered."));
    }
    this.pending.clear();
    this.handlers.ended(error);
  }

  request(method: string, params: Json = {}): Promise<Json> {
    if (this.ended) return Promise.reject(new Error("Codex is no longer running."));
    const id = this.nextId++;
    return new Promise<Json>((resolve, reject) => {
      this.pending.set(String(id), {
        method,
        resolve: (r) => resolve(isObject(r) ? r : {}),
        reject,
      });
      this.process.write(`${JSON.stringify({ id, method, params })}\n`).catch((err: unknown) => {
        this.pending.delete(String(id));
        reject(err instanceof Error ? err : new Error("Codex isn't accepting input."));
      });
    });
  }

  notify(method: string, params?: Json): Promise<void> {
    return this.process.write(`${JSON.stringify({ method, ...(params ? { params } : {}) })}\n`);
  }

  respond(id: RequestId, result: Json): Promise<void> {
    return this.process.write(`${JSON.stringify({ id, result })}\n`);
  }

  respondError(id: RequestId, message: string, code = -32601): Promise<void> {
    return this.process.write(`${JSON.stringify({ id, error: { code, message } })}\n`);
  }
}

/** Read-only requests to a short-lived app server, using the same user and environment as the harness. */
export async function probeCodex<T>(
  opts: {
    launcher: ProcessLauncher;
    command: string;
    user: string;
    cwd: string;
    env: Record<string, string>;
    label: string;
    timeoutMs: number;
  },
  read: (rpc: CodexRpc) => Promise<T>,
): Promise<T> {
  const proc = await opts.launcher.start({
    user: opts.user,
    argv: [opts.command, ...CODEX_APP_SERVER_ARGS],
    cwd: opts.cwd,
    env: opts.env,
    label: opts.label,
  });
  const rpc = new CodexRpc(proc, {
    notification: () => {},
    serverRequest: (id) =>
      void rpc.respondError(id, "TurnPanel is only reading Codex metadata.").catch(() => {}),
    unreadable: () => {},
    ended: () => {},
  });
  void new StderrTail(proc.stderr);
  try {
    return await withTimeout(
      (async () => {
        await rpc.request("initialize", {
          clientInfo: CODEX_CLIENT_INFO,
          capabilities: { experimentalApi: false },
        });
        await rpc.notify("initialized");
        return read(rpc);
      })(),
      opts.timeoutMs,
      `Timed out reading ${opts.label}.`,
    );
  } finally {
    await endProcess(proc, 2000).catch(() => {});
  }
}
