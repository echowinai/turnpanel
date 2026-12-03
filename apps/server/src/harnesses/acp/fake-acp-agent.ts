import { type AgentConnection, agent, ndJsonStream } from "@agentclientprotocol/sdk/unstable";
import type { FakeStart } from "../fake-process.js";
import type { HarnessProcess, ProcessLauncher } from "../types.js";

type Json = Record<string, unknown>;

export interface Received {
  method: string;
  params: Json;
}

/** What a test says an ACP agent does. Every handler gets the request's params and answers with its result. */
export interface AcpScript {
  initialize?(params: Json): Json;
  authenticate?(params: Json): Json;
  newSession?(params: Json): Json;
  resume?(params: Json): Json;
  load?(params: Json, agent: AgentConnection): Promise<Json> | Json;
  setMode?(params: Json): Json;
  setConfig?(params: Json): Json;
  setModel?(params: Json): Json;
  /** A prompt. It can send updates and permission requests through `agent` and answers when the turn ends. */
  prompt?(params: Json, agent: AgentConnection, signal: AbortSignal): Promise<Json> | Json;
  cancel?(params: Json): void;
  /** What the agent writes to stderr as it starts (a CLI's own logging). */
  stderr?: string;
  /** Requests by name that the agent answers beyond the standard ones (`_session/steering`). */
  requests?: Record<string, (params: Json, agent: AgentConnection) => Promise<Json> | Json>;
}

export const DEFAULT_INIT: Json = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    sessionCapabilities: { resume: {}, close: {} },
    promptCapabilities: { image: true },
    mcpCapabilities: { http: true },
  },
  authMethods: [],
};

/**
 * An ACP agent that runs inside the test, speaking real ACP over bytes through the SDK's own agent
 * side, presented as a harness process. What the adapter sends is recorded in `received`.
 */
export class FakeAcpProcess implements HarnessProcess {
  readonly received: Received[] = [];
  /** The agent's side of the connection, for sending updates and requests. */
  connection!: AgentConnection;
  readonly signals: string[] = [];
  private readonly toAgent = new TransformStream<Uint8Array, Uint8Array>();
  private readonly fromAgent = new TransformStream<Uint8Array, Uint8Array>();
  private readonly writer = this.toAgent.writable.getWriter();
  private resolveExit!: (e: { code: number | null; signal: string | null }) => void;
  readonly exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    this.resolveExit = resolve;
  });
  readonly stdout: AsyncIterable<Uint8Array> = this.fromAgent
    .readable as unknown as AsyncIterable<Uint8Array>;
  readonly stderr: AsyncIterable<Uint8Array>;
  private stderrText = "";

  constructor(script: AcpScript) {
    const written = script.stderr;
    this.stderr = (async function* () {
      if (written) yield new TextEncoder().encode(written);
    })();
    const log = (method: string, params: unknown) =>
      this.received.push({ method, params: (params ?? {}) as Json });
    const app = agent({ name: "fake-acp-agent" });
    const on = (method: string, handler: (params: Json, signal: AbortSignal) => unknown) =>
      (
        app.onRequest as (
          m: string,
          p: (x: unknown) => unknown,
          h: (c: { params: Json; signal: AbortSignal }) => unknown,
        ) => unknown
      )(
        method,
        (x) => x,
        (ctx) => {
          log(method, ctx.params);
          return handler(ctx.params, ctx.signal);
        },
      );
    on("initialize", (p) => script.initialize?.(p) ?? DEFAULT_INIT);
    on("authenticate", (p) => script.authenticate?.(p) ?? {});
    on("session/new", (p) => script.newSession?.(p) ?? { sessionId: "sess_1" });
    on("session/resume", (p) => script.resume?.(p) ?? {});
    on("session/load", (p) => script.load?.(p, this.connection) ?? {});
    on("session/set_mode", (p) => script.setMode?.(p) ?? {});
    on("session/set_config_option", (p) => script.setConfig?.(p) ?? { configOptions: [] });
    on("session/set_model", (p) => script.setModel?.(p) ?? {});
    for (const [method, handler] of Object.entries(script.requests ?? {}))
      on(method, (p) => handler(p, this.connection));
    on(
      "session/prompt",
      (p, signal) => script.prompt?.(p, this.connection, signal) ?? { stopReason: "end_turn" },
    );
    (
      app.onNotification as (
        m: string,
        p: (x: unknown) => unknown,
        h: (c: { params: Json }) => void,
      ) => unknown
    )(
      "session/cancel",
      (x) => x,
      (ctx) => {
        log("session/cancel", ctx.params);
        script.cancel?.(ctx.params);
      },
    );
    this.connection = app.connect(ndJsonStream(this.fromAgent.writable, this.toAgent.readable));
    void this.connection.closed.finally(() => this.exit(0));
  }

  async write(data: string | Uint8Array): Promise<void> {
    await this.writer.write(typeof data === "string" ? new TextEncoder().encode(data) : data);
  }

  async closeStdin(): Promise<void> {
    await this.writer.close().catch(() => {});
    this.exit(0);
  }

  async signal(signal: "SIGINT" | "SIGTERM" | "SIGKILL"): Promise<void> {
    this.signals.push(signal);
    if (signal !== "SIGINT") this.exit(null, signal);
  }

  /** The process dies on its own. */
  exit(code: number | null, signal: string | null = null): void {
    this.resolveExit({ code, signal });
    void this.fromAgent.writable.close().catch(() => {});
  }

  get stderrOutput(): string {
    return this.stderrText;
  }

  methods(): string[] {
    return this.received.map((r) => r.method);
  }

  of(method: string): Json[] {
    return this.received.filter((r) => r.method === method).map((r) => r.params);
  }
}

/** Hands out `FakeAcpProcess`es, one per start, and records the files adapters write for them. */
export class FakeAcpLauncher implements ProcessLauncher {
  readonly starts: FakeStart[] = [];
  readonly files = new Map<string, { text: string; mode: number; user: string }>();
  readonly processes: FakeAcpProcess[] = [];

  constructor(private readonly script: AcpScript | ((start: FakeStart) => AcpScript)) {}

  async start(opts: FakeStart): Promise<HarnessProcess> {
    this.starts.push(opts);
    const process = new FakeAcpProcess(typeof this.script === "function" ? this.script(opts) : this.script);
    this.processes.push(process);
    return process;
  }

  async writeFile(opts: { user: string; path: string; bytes: Uint8Array; mode: number }): Promise<void> {
    this.files.set(opts.path, {
      text: new TextDecoder().decode(opts.bytes),
      mode: opts.mode,
      user: opts.user,
    });
  }
}
