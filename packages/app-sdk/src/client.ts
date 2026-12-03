import { type UploadOptions, type UploadSource, uploadFile } from "@turnpanel/api/upload";
import { embedJob, type JobChatHandle } from "./embed.js";
import type { AppToolMap } from "./generated/tools.gen.js";
import { APP_TOOL_NAMES } from "./generated/tools.gen.js";
import {
  type AppContext,
  type AppToHost,
  type BridgeError,
  type EmbedOptions,
  externalUrl,
  type Hello,
  type HostMethod,
  type HostToApp,
  isInit,
  type JobLink,
  PROTOCOL_VERSION,
} from "./protocol.js";

export type AppToolName = keyof AppToolMap;
export type AppToolInput<N extends AppToolName> = AppToolMap[N]["input"];
export type AppToolOutput<N extends AppToolName> = AppToolMap[N]["output"];

/** A failed call. `code` is the registry's error code (api.md section 8), or `bridge_closed` when the connection is gone. A tool the manifest didn't declare is `forbidden`. */
export class TurnpanelError extends Error {
  readonly code: string;
  constructor(error: BridgeError) {
    super(error.message);
    this.name = "TurnpanelError";
    this.code = error.code;
  }
}

export type SqlValue = string | number | boolean | null;
export type SqlParams = readonly SqlValue[] | Record<string, SqlValue>;
export type StorageScopeName = "app" | "person" | `shared:${string}`;
/** The person using the app: `image` is a data URL for an `<img>` src, or null when they have no photo. */
export type Profile = AppToolOutput<"people.myProfile">;
/** Someone who can reach the space: `image` is a data URL for an `<img>` src, or null when they have no photo. */
export type SpacePerson = AppToolOutput<"people.inSpace">["items"][number];

/**
 * What `subscribe("job.status")` delivers for each job this app started (needs the `tools:jobs.start` grant):
 * to the person who owns the job. A `waiting` job needs the person to approve or answer something.
 */
export interface JobStatusEvent {
  jobId: string;
  status: "queued" | "starting" | "running" | "waiting" | "idle" | "interrupted" | "failed";
  reason?: string;
}

export interface Turnpanel {
  readonly context: AppContext;
  /** Upload a File or Blob using the manifest's files.write grant. */
  upload(path: string, file: UploadSource, options?: UploadOptions): Promise<void>;
  /** Called when the theme, mount or props change. Returns an unsubscribe function. */
  onContext(listener: (context: AppContext) => void): () => void;
  /** Call a registry tool this app's manifest declares. Types come from packages/api. */
  call<N extends AppToolName>(tool: N, args: AppToolInput<N>): Promise<AppToolOutput<N>>;
  /**
   * The name and photo of the person using the app, never anyone else's. Needs no capability. `image` is null when
   * they have no photo: show a fallback such as their initials.
   */
  profile(): Promise<Profile>;
  /**
   * Everyone who can reach the space the app runs in, with their id, name and photo; never anyone outside it. Needs
   * the `tools:people.inSpace` capability.
   */
  people(): Promise<SpacePerson[]>;
  readonly storage: {
    get<T = unknown>(key: string, options?: { scope?: StorageScopeName }): Promise<T | undefined>;
    set(key: string, value: unknown, options?: { scope?: StorageScopeName }): Promise<void>;
    delete(key: string, options?: { scope?: StorageScopeName }): Promise<boolean>;
    list(options?: { scope?: StorageScopeName; prefix?: string; limit?: number }): Promise<string[]>;
  };
  readonly db: {
    query<Row = Record<string, unknown>>(sql: string, params?: SqlParams): Promise<Row[]>;
    exec(sql: string, params?: SqlParams): Promise<{ changes: number; lastInsertRowid: number }>;
    batch(
      statements: readonly { sql: string; params?: SqlParams }[],
    ): Promise<{ changes: number; lastInsertRowid: number }[]>;
  };
  /** Live data: `db.changed { tables }`, `storage.changed { key }`, `job.status` and so on, filtered by the app's grants. */
  subscribe(topic: "job.status", listener: (data: JobStatusEvent) => void): () => void;
  subscribe(topic: string, listener: (data: unknown) => void): () => void;
  readonly nav: { open(view: string, props?: Record<string, unknown>): Promise<void> };
  present(): Promise<void>;
  exitPresent(): Promise<void>;
  exportPdf(): Promise<void>;
  readonly clipboard: { write(text: string): Promise<void> };
  /**
   * Opens a web address outside TurnPanel: a new tab in a browser, the default browser in the desktop app or a
   * phone. Only `https:` and `http:` addresses (anything else is refused with `invalid_input`), and only from a
   * person's click or key press (otherwise `forbidden`). Links with `target="_blank"` do this by themselves.
   */
  readonly link: { open(url: string): Promise<void> };
  /**
   * Jobs this app started (their origin is the app; needs `tools:jobs.start`). `check` says whether the job is
   * still there, so a button can be disabled; `open` takes the person to it in TurnPanel and resolves with the same
   * answer, without navigating when the job is `missing`. Another job is refused with `forbidden`.
   */
  readonly job: {
    check(jobId: string): Promise<JobLink>;
    open(jobId: string): Promise<JobLink>;
    /**
     * Shows the job's chat (transcript, tool calls, live updates and the message box) over `element`, drawn by
     * TurnPanel itself, so it looks and works as in a job's page and the app never reads the conversation. Size the
     * element; the chat follows it as the page scrolls. `readOnly` leaves out the message box, `compact` the header
     * and the composer's controls. Same rule as `open`: only jobs this app started.
     */
    embed(element: HTMLElement, jobId: string, options?: EmbedOptions): JobChatHandle;
  };
  readonly ui: {
    /** Tells the host how tall the app is, so an inline card fits it (up to 640px). */
    resize(height: number): void;
    /** Sends a line to the host: warnings and errors reach apps.logs, and apps.test reads them. `source` is `error` for an uncaught error. The runtime forwards console output here. */
    log(level: "log" | "info" | "warn" | "error", text: string, source?: "console" | "error"): void;
    /** The current value of a design token, such as "color-ink" or "radius-md". */
    token(name: string): string;
    /** Tells the host the app's first render is on screen, which ends its loading state. The runtime calls it. */
    ready(): void;
  };
}

/** What the client needs from the page it runs in; tests pass fakes. */
export interface ClientEnvironment {
  parent: { postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void };
  addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  document: { documentElement: HTMLElement };
  getComputedStyle(element: Element): CSSStyleDeclaration;
}

function validateTool(tool: string): asserts tool is AppToolName {
  if (!(APP_TOOL_NAMES as readonly string[]).includes(tool)) {
    throw new TurnpanelError({
      code: "not_found",
      message: `${tool} isn't a tool apps can call. Apps can call: ${APP_TOOL_NAMES.join(", ")}.`,
    });
  }
}

/**
 * Connects to the host and resolves with the client once the host has sent the first context. Rejects after
 * `timeoutMs` so an app opened outside TurnPanel says so instead of hanging.
 */
export function connect(
  env: ClientEnvironment = window as unknown as ClientEnvironment,
  timeoutMs = 10_000,
): Promise<Turnpanel> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (event: MessageEvent) => {
      if (!isInit(event.data) || !event.ports[0]) return;
      env.removeEventListener("message", onMessage);
      if (timer) clearTimeout(timer);
      resolve(createClient(event.ports[0], event.data.context, env));
    };
    env.addEventListener("message", onMessage);
    timer = setTimeout(() => {
      env.removeEventListener("message", onMessage);
      reject(new Error("This app has to be opened inside TurnPanel. The host didn't answer."));
    }, timeoutMs);
    env.parent.postMessage({ type: "tp:hello", version: PROTOCOL_VERSION, ready: true } satisfies Hello, "*");
  });
}

export function createClient(
  port: MessagePort,
  initial: AppContext,
  env: Pick<ClientEnvironment, "document" | "getComputedStyle"> = window as unknown as ClientEnvironment,
): Turnpanel {
  let context = initial;
  let nextId = 1;
  let closed = false;
  const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const contextListeners = new Set<(c: AppContext) => void>();
  const topicListeners = new Map<string, Set<(data: unknown) => void>>();

  const send = (message: AppToHost) => port.postMessage(message);

  port.onmessage = (event: MessageEvent<HostToApp>) => {
    const m = event.data;
    if (m.type === "response") {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.value);
      else p.reject(new TurnpanelError(m.error));
    } else if (m.type === "event") {
      for (const l of topicListeners.get(m.topic) ?? []) l(m.data);
    } else if (m.type === "context") {
      context = m.context;
      for (const l of contextListeners) l(context);
    }
  };

  const request = <T>(build: (id: number) => AppToHost): Promise<T> => {
    if (closed) {
      return Promise.reject(
        new TurnpanelError({
          code: "bridge_closed",
          message: "The connection to TurnPanel is closed. Reload the app.",
        }),
      );
    }
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      send(build(id));
    });
  };

  const call = async <N extends AppToolName>(tool: N, args: AppToolInput<N>): Promise<AppToolOutput<N>> => {
    validateTool(tool);
    return request((id) => ({ type: "call", id, tool, args }));
  };
  const hostValue = <T>(method: HostMethod, args?: unknown) =>
    request<T>((id) => ({ type: "host", id, method, args }));
  const host = (method: HostMethod, args?: unknown) => hostValue<void>(method, args).then(() => undefined);
  const scoped = (scope?: StorageScopeName) => scope ?? "app";

  const client: Turnpanel = {
    get context() {
      return context;
    },
    onContext(listener) {
      contextListeners.add(listener);
      return () => contextListeners.delete(listener);
    },
    call,
    upload: (path, file, options) => uploadFile((input) => call("files.write", input), path, file, options),
    profile: () => call("people.myProfile", {}),
    people: async () => (await call("people.inSpace", {})).items,
    storage: {
      async get<T>(key: string, options: { scope?: StorageScopeName } = {}) {
        const r = await call("storage.get", { scope: scoped(options.scope), key });
        return r.found ? (r.value as T) : undefined;
      },
      async set(key, value, options = {}) {
        await call("storage.set", { scope: scoped(options.scope), key, value });
      },
      async delete(key, options = {}) {
        return (await call("storage.delete", { scope: scoped(options.scope), key })).removed;
      },
      async list(options = {}) {
        const r = await call("storage.list", {
          scope: scoped(options.scope),
          prefix: options.prefix ?? "",
          limit: options.limit ?? 100,
        });
        return r.keys;
      },
    },
    db: {
      async query<Row = Record<string, unknown>>(sql: string, params: SqlParams = []) {
        const r = await call("db.query", { sql, params: params as never });
        return r.rows as Row[];
      },
      exec: (sql, params = []) => call("db.exec", { sql, params: params as never }),
      async batch(statements) {
        const r = await call("db.batch", {
          statements: statements.map((s) => ({ sql: s.sql, params: (s.params ?? []) as never })),
        });
        return r.results;
      },
    },
    // biome-ignore lint/suspicious/noExplicitAny: the typed overloads on Turnpanel narrow the payload per topic
    subscribe(topic: string, listener: (data: any) => void) {
      let set = topicListeners.get(topic);
      if (!set) {
        set = new Set();
        topicListeners.set(topic, set);
        send({ type: "subscribe", topic });
      }
      set.add(listener);
      return () => {
        const current = topicListeners.get(topic);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) {
          topicListeners.delete(topic);
          send({ type: "unsubscribe", topic });
        }
      };
    },
    nav: { open: (view, props) => host("nav.open", { view, props }) },
    present: () => host("present"),
    exitPresent: () => host("exitPresent"),
    exportPdf: () => host("exportPdf"),
    clipboard: { write: (text) => host("clipboard.write", { text }) },
    link: {
      open: (url) =>
        externalUrl(url)
          ? host("link.open", { url })
          : Promise.reject(
              new TurnpanelError({
                code: "invalid_input",
                message: "Apps can open https and http links only.",
              }),
            ),
    },
    job: {
      check: (jobId) => hostValue<JobLink>("job.check", { jobId }),
      open: (jobId) => hostValue<JobLink>("job.open", { jobId }),
      embed: (element, jobId, options) =>
        embedJob({ send, ask: (args) => hostValue<JobLink>("job.embed", args) }, element, jobId, options),
    },
    ui: {
      resize: (height) => send({ type: "resize", height }),
      log: (level, text, source) => send({ type: "log", level, text, ...(source ? { source } : {}) }),
      token: (name) =>
        env
          .getComputedStyle(env.document.documentElement)
          .getPropertyValue(`--tp-${name.startsWith("--tp-") ? name.slice(5) : name}`)
          .trim(),
      ready: () => send({ type: "ready" }),
    },
  };

  port.onmessageerror = () => {
    closed = true;
    for (const p of pending.values()) {
      p.reject(new TurnpanelError({ code: "bridge_closed", message: "The connection to TurnPanel closed." }));
    }
    pending.clear();
  };
  return client;
}
