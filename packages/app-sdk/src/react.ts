import {
  type CSSProperties,
  createElement,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  AppToolInput,
  AppToolName,
  AppToolOutput,
  Profile,
  SpacePerson,
  SqlParams,
  StorageScopeName,
  Turnpanel,
} from "./client.js";
import { getTurnpanel } from "./current.js";
import type { JobChatHandle } from "./embed.js";
import type { AppContext, JobLink } from "./protocol.js";

export * from "./charts.js";
export * from "./components.js";
export { openExternal } from "./current.js";
export * from "./icons.js";
export * from "./widgets.js";

/** The connected client, for code that isn't a hook. */
export const turnpanel: Pick<
  Turnpanel,
  "call" | "profile" | "people" | "storage" | "db" | "subscribe" | "nav" | "ui" | "link" | "clipboard" | "job"
> & {
  present(): Promise<void>;
  exitPresent(): Promise<void>;
  exportPdf(): Promise<void>;
  readonly context: AppContext;
} = {
  call: (tool, args) => getTurnpanel().call(tool, args),
  profile: () => getTurnpanel().profile(),
  people: () => getTurnpanel().people(),
  get storage() {
    return getTurnpanel().storage;
  },
  get db() {
    return getTurnpanel().db;
  },
  // biome-ignore lint/suspicious/noExplicitAny: the typed overloads on Turnpanel narrow the payload per topic
  subscribe: (topic: string, listener: (data: any) => void) => getTurnpanel().subscribe(topic, listener),
  get nav() {
    return getTurnpanel().nav;
  },
  get ui() {
    return getTurnpanel().ui;
  },
  get link() {
    return getTurnpanel().link;
  },
  get clipboard() {
    return getTurnpanel().clipboard;
  },
  get job() {
    return getTurnpanel().job;
  },
  present: () => getTurnpanel().present(),
  exitPresent: () => getTurnpanel().exitPresent(),
  exportPdf: () => getTurnpanel().exportPdf(),
  get context() {
    return getTurnpanel().context;
  },
};

/** Theme, mount, view, props and the person's display name; re-renders when the host changes them. */
export function useContext(): AppContext {
  const tp = getTurnpanel();
  return useSyncExternalStore(
    (onChange) => tp.onContext(onChange),
    () => tp.context,
  );
}

export interface Loadable<T> {
  value: T | undefined;
  /**
   * True only until the first answer arrives. A refresh (a change, a poll, new arguments, `reload()`) keeps the last
   * value on screen and leaves this false, so a page that shows a skeleton while `loading` never swaps itself out
   * on an update and keeps its focus, scroll and typed input.
   */
  loading: boolean;
  /** True while a refresh is on its way, with the last value still shown. For a quiet hint at most, never a skeleton. */
  refreshing: boolean;
  error: Error | undefined;
  reload(): void;
}

export interface LiveOptions {
  /** Load again every this many milliseconds, paused while the app is hidden. For data no change event covers. */
  every?: number;
}

interface LoadState<T> {
  value: T | undefined;
  loaded: boolean;
  refreshing: boolean;
  error: Error | undefined;
  /** The number of the load whose answer is shown; loads are numbered as they start. */
  seq: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The next answer, reusing every part of the previous one that is equal to it: an unchanged answer is the same
 * object, and an unchanged row keeps its identity (matched by `id` when rows have one), so memoised children and
 * effects that depend on the data don't run again and React touches only the DOM that changed.
 */
export function shareEqual<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return previous as T;
  if (Array.isArray(previous) && Array.isArray(next)) {
    const byId = new Map<unknown, unknown>();
    for (const item of previous) if (isPlainObject(item) && "id" in item) byId.set(item.id, item);
    let same = previous.length === next.length;
    const out = next.map((item, i) => {
      const match =
        isPlainObject(item) && "id" in item && byId.has(item.id) ? byId.get(item.id) : previous[i];
      const shared = shareEqual(match, item);
      if (shared !== previous[i]) same = false;
      return shared;
    });
    return (same ? previous : out) as T;
  }
  if (isPlainObject(previous) && isPlainObject(next)) {
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(previous).length;
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      out[k] = shareEqual(previous[k], next[k]);
      if (out[k] !== previous[k] || !(k in previous)) same = false;
    }
    return (same ? previous : out) as T;
  }
  return next;
}

function useLoadState<T>(
  load: () => Promise<T>,
  key: string,
  topics: readonly string[],
  every: number | undefined,
): { state: LoadState<T>; started: { readonly current: number }; reload(): void } {
  const [state, setState] = useState<LoadState<T>>({
    value: undefined,
    loaded: false,
    refreshing: false,
    error: undefined,
    seq: 0,
  });
  const [tick, setTick] = useState(0);
  const started = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  // `key` stands for the load's inputs; the closure itself changes every render.
  useEffect(() => {
    let live = true;
    const seq = ++started.current;
    // The last answer stays on screen while the next one loads: no skeleton, no emptied list.
    setState((s) => (!s.loaded || s.refreshing ? s : { ...s, refreshing: true }));
    loadRef.current().then(
      (value) =>
        live &&
        setState((s) => ({
          value: shareEqual(s.value, value),
          loaded: true,
          refreshing: false,
          error: undefined,
          seq,
        })),
      (error: unknown) =>
        live &&
        setState((s) => ({
          ...s,
          refreshing: false,
          error: error instanceof Error ? error : new Error(String(error)),
          seq,
        })),
    );
    return () => {
      live = false;
    };
  }, [key, tick]);
  const tp = getTurnpanel();
  useEffect(() => {
    const offs = topics.map((t) => tp.subscribe(t, () => setTick((n) => n + 1)));
    return () => {
      for (const off of offs) off();
    };
  }, [tp, topics.join("|")]);
  useEffect(() => {
    if (!every || every <= 0 || typeof document === "undefined") return;
    let missed = false;
    const timer = setInterval(() => {
      if (document.hidden) missed = true;
      else setTick((n) => n + 1);
    }, every);
    // A poll skipped while hidden runs as soon as the app is shown again.
    const onVisible = () => {
      if (!document.hidden && missed) {
        missed = false;
        setTick((n) => n + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [every]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { state, started, reload };
}

function useLoad<T>(
  load: () => Promise<T>,
  key: string,
  topics: readonly string[],
  every?: number,
): Loadable<T> {
  const { state, reload } = useLoadState(load, key, topics, every);
  return {
    value: state.value,
    loading: !state.loaded && state.error === undefined,
    refreshing: state.refreshing,
    error: state.error,
    reload,
  };
}

/**
 * Your own load kept fresh without flicker, for what `useDb` and `useQuery` don't cover (several calls combined,
 * say): it reruns when `key` changes, on each of `topics` (such as `"db.changed"`), every `every` ms while shown,
 * and on `reload()`, keeping the last value on screen meanwhile. `key` stands for the load's inputs.
 */
export function useLive<T>(
  load: () => Promise<T>,
  key: string,
  options: LiveOptions & { topics?: readonly string[] } = {},
): Loadable<T> {
  return useLoad(load, key, options.topics ?? [], options.every);
}

/**
 * A saved value that persists across opens. `app` scope (the default) is shared by everyone who opens the app,
 * `person` is private to the viewer.
 */
export function useStorage<T>(
  key: string,
  initial: T,
  options: { scope?: StorageScopeName } = {},
): [T, (next: T | ((previous: T) => T)) => Promise<void>, { loading: boolean }] {
  const scope = options.scope ?? "app";
  const { state, started, reload } = useLoadState(
    () => getTurnpanel().storage.get<T>(key, { scope }),
    `${scope}/${key}`,
    ["storage.changed"],
    undefined,
  );
  // What the person just set, shown until a load that started after their last write lands. An earlier load
  // can't put an older value back under their typing.
  const [local, setLocal] = useState<{ value: T; after: number } | undefined>(undefined);
  const pending = useRef(0);
  const showLocal = local !== undefined && state.seq <= local.after;
  const value = showLocal ? local.value : state.value !== undefined ? state.value : initial;
  const latest = useRef(value);
  latest.current = value;
  const set = useCallback(
    async (next: T | ((previous: T) => T)) => {
      const resolved = typeof next === "function" ? (next as (p: T) => T)(latest.current) : next;
      latest.current = resolved;
      pending.current += 1;
      setLocal({ value: resolved, after: Number.POSITIVE_INFINITY });
      try {
        await getTurnpanel().storage.set(key, resolved, { scope });
      } catch (error) {
        reload();
        throw error;
      } finally {
        pending.current -= 1;
        if (pending.current === 0) {
          const after = started.current;
          setLocal((l) => (l && l.after === Number.POSITIVE_INFINITY ? { ...l, after } : l));
        }
      }
    },
    [key, scope, reload, started],
  );
  return [value, set, { loading: !state.loaded && state.error === undefined }];
}

/** Calls a registry tool and keeps the result fresh. */
export function useQuery<N extends AppToolName>(
  tool: N,
  args: AppToolInput<N>,
  options: LiveOptions & { topics?: readonly string[] } = {},
): Loadable<AppToolOutput<N>> {
  const defaults = tool === "harnesses.usage" ? ["usage.changed", "account.changed"] : [];
  return useLoad(
    () => getTurnpanel().call(tool, args),
    `${tool}:${JSON.stringify(args)}`,
    options.topics ?? defaults,
    options.every,
  );
}

/**
 * The name and photo of the person using the app. `value.image` is a data URL for an `<img>` src, or null when
 * they have no photo, so draw a fallback such as their initials.
 */
export function useProfile(): Loadable<Profile> {
  return useLoad(() => getTurnpanel().profile(), "people.myProfile", []);
}

/**
 * Everyone who can reach the space the app runs in, with their id, name and photo (`image` null when they have
 * none). Needs the `tools:people.inSpace` capability.
 */
export function usePeople(): Loadable<SpacePerson[]> {
  return useLoad(() => getTurnpanel().people(), "people.inSpace", []);
}

/** Runs a read-only SQL query on the app's database and reruns it when a table changes. */
export function useDb<Row = Record<string, unknown>>(
  sql: string,
  params: SqlParams = [],
  options: LiveOptions = {},
): Loadable<Row[]> {
  return useLoad(
    () => getTurnpanel().db.query<Row>(sql, params),
    `${sql}:${JSON.stringify(params)}`,
    ["db.changed"],
    options.every,
  );
}

export interface JobLinkState {
  /** The job as the host last saw it; undefined while loading or with no job id. */
  link: JobLink | undefined;
  loading: boolean;
  /** Set when the host refused, such as `forbidden` for a job this app didn't start. */
  error: Error | undefined;
  /** False while loading, on an error, or when the job is gone: disable the button then. */
  canOpen: boolean;
  /** Takes the person to the job in TurnPanel. Resolves with the latest answer. */
  open(): Promise<JobLink | undefined>;
}

/**
 * A button's worth of state for opening a job this app started (`tools:jobs.start`): whether it still exists, and
 * `open()`. It checks again when the job's status changes.
 */
export function useJobLink(jobId: string | null | undefined): JobLinkState {
  const loaded = useLoad(
    () => (jobId ? getTurnpanel().job.check(jobId) : Promise.resolve(undefined)),
    `job:${jobId ?? ""}`,
    ["job.status"],
  );
  const [opened, setOpened] = useState<JobLink | undefined>(undefined);
  useEffect(() => setOpened(undefined), [loaded.value]);
  const link = opened ?? loaded.value;
  const open = useCallback(async () => {
    if (!jobId) return undefined;
    const answer = await getTurnpanel().job.open(jobId);
    setOpened(answer);
    return answer;
  }, [jobId]);
  // An answer for an earlier job id doesn't count once the id has changed.
  const current = jobId && link?.jobId === jobId ? link : undefined;
  return {
    link: current,
    loading: Boolean(jobId) && !current && loaded.loading,
    error: loaded.error,
    canOpen: !loaded.error && current !== undefined && current.state !== "missing",
    open,
  };
}

export interface JobChatProps {
  /** A job this app started (`tools:jobs.start`). Nothing is shown without one. */
  jobId: string | null | undefined;
  /** Leave out the message box: the person follows the job but can't write to it here. */
  readOnly?: boolean;
  /** Leave out the header and the composer's controls, for a card or the sidebar. */
  compact?: boolean;
  className?: string;
  /** Give the chat a size: a height, or a flex parent it grows in. The default is 480px tall. */
  style?: CSSProperties;
  /** Told the job's state once the host answers, or the refusal, such as `forbidden` for a job this app didn't start. */
  onState?(link: JobLink | undefined, error: Error | undefined): void;
  /** Shown when the job was deleted. The default is one quiet line. */
  missing?: ReactNode;
}

/**
 * A job's chat in the app's page: TurnPanel draws its own transcript, tool calls, live updates and message box over
 * this element, in the same tokens and theme as a job's page. The app reserves the room; while the host checks the
 * job (or where it can't draw it, as in `apps.test`) the element shows a quiet line instead.
 */
export function JobChat({
  jobId,
  readOnly = false,
  compact = false,
  className,
  style,
  onState,
  missing,
}: JobChatProps): ReactElement {
  const element = useRef<HTMLDivElement>(null);
  const handle = useRef<JobChatHandle | null>(null);
  const [state, setState] = useState<{ link?: JobLink; error?: Error; jobId?: string }>({});
  const report = useRef(onState);
  report.current = onState;
  const options = useRef({ readOnly, compact });
  options.current = { readOnly, compact };

  useEffect(() => {
    const el = element.current;
    if (!el || !jobId) return;
    let live = true;
    const h = getTurnpanel().job.embed(el, jobId, options.current);
    handle.current = h;
    setState({ jobId });
    const settle = (link: JobLink | undefined, error: Error | undefined) => {
      if (!live) return;
      setState({ jobId, ...(link ? { link } : {}), ...(error ? { error } : {}) });
      report.current?.(link, error);
    };
    h.ready.then(
      (link) => settle(link, undefined),
      (e: unknown) => settle(undefined, e instanceof Error ? e : new Error(String(e))),
    );
    return () => {
      live = false;
      handle.current = null;
      h.destroy();
    };
  }, [jobId]);

  // Options change in place: the same chat, told again.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    handle.current?.update({ readOnly, compact }).catch(() => {});
  }, [readOnly, compact]);

  const shown = state.jobId === jobId ? state : {};
  const line = (text: string, tone?: string) =>
    createElement(
      "p",
      { className: tone ? "tp-notice" : "tp-meta", "data-tone": tone, role: "status" },
      text,
    );
  const refused = (shown.error as { code?: string } | undefined)?.code === "forbidden";
  const body = !jobId
    ? null
    : shown.error
      ? line(
          refused
            ? "This app can show only the jobs it started."
            : `The job's chat couldn't be shown. ${shown.error.message}`,
          "error",
        )
      : shown.link?.state === "missing"
        ? (missing ?? line("This job was deleted."))
        : line("Loading the job's chat…");
  return createElement(
    "div",
    {
      ref: element,
      className,
      "data-tp-job-chat": jobId ?? "",
      style: { height: 480, minHeight: 0, ...style },
    },
    body,
  );
}

/** Run a widget action, then re-query its affected loads. Failures keep the last good values. */
export function useAction<A, T>(
  action: (args: A) => Promise<T>,
  queries: readonly Pick<Loadable<unknown>, "reload">[] = [],
) {
  const latest = useRef({ action, queries });
  latest.current = { action, queries };
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error>();
  const run = useCallback(async (args: A) => {
    setPending(true);
    setError(undefined);
    try {
      const result = await latest.current.action(args);
      for (const query of latest.current.queries) query.reload();
      return result;
    } catch (cause) {
      setError(cause instanceof Error ? cause : new Error(String(cause)));
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);
  return { run, pending, error };
}
