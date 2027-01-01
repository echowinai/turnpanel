import {
  type InfiniteData,
  QueryClient,
  type QueryKey,
  type UseMutationOptions,
  type UseQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  ApiError,
  type Job,
  railMarker,
  type Space,
  spaceJobsEvent,
  spaceRuntimeEvent,
  type Topic,
} from "@turnpanel/api";
import { createContext, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { isLowSpecDevice } from "../design/device";
import { refreshSettledThread } from "../jobs/thread-cache";
import { checkForNewBuild } from "../shell/stale-build";
import { type ApiClient, api } from "./client";
import { type JobsCache, type JobsListInput, jobFitsList, jobsInCache, mapJobsCache } from "./job-cache";
import type { StreamClient, StreamStatus } from "./stream";
import type { RailMarkers } from "./stream-events";
import type { ToolInput, ToolName, ToolOutput } from "./tools";

/** Every tool query lives under ["tool", name, space, input] so one prefix can reach a tool, or one space's. */
export const toolKey = (name: ToolName, space: string | null, input?: unknown): QueryKey =>
  input === undefined ? ["tool", name, space] : ["tool", name, space, input];

export const RAIL_KEY: QueryKey = ["stream", "rail"];

const ApiContext = createContext<ApiClient>(api);
const StreamContext = createContext<StreamClient | null>(null);

export function ApiProvider({ client, children }: { client: ApiClient; children: ReactNode }) {
  return <ApiContext.Provider value={client}>{children}</ApiContext.Provider>;
}
export const useApi = () => useContext(ApiContext);

/**
 * A query client that sends the person to sign in when any call answers `unauthenticated`
 * (screens: "Redirect to /sign-in when a call answers unauthenticated").
 */
export function createQueryClient(
  onUnauthenticated: () => void,
  /** The organization is switching to another machine, or has moved (migration.md sections 6.1 and 6.4). */
  onMoving?: (error: ApiError) => void,
): QueryClient {
  const handle = (error: unknown) => {
    // An input the server refuses may mean this page is older than the server: offer the reload at once.
    if (error instanceof ApiError && error.code === "invalid_input") void checkForNewBuild(true);
    if (error instanceof ApiError && error.code === "unauthenticated") onUnauthenticated();
    else if (
      onMoving &&
      error instanceof ApiError &&
      (error.details?.reason === "moving" || error.details?.reason === "moved")
    )
      onMoving(error);
  };
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        gcTime: isLowSpecDevice() ? 2 * 60_000 : 5 * 60_000,
        // Retrying a refusal only delays the message; unreachable servers get a few tries.
        retry: (count, error) => !(error instanceof ApiError && error.code !== "unavailable") && count < 2,
      },
    },
  });
  client.getQueryCache().config.onError = handle;
  client.getMutationCache().config.onError = handle;
  return client;
}

type QueryExtras<N extends ToolName> = Omit<UseQueryOptions<ToolOutput<N>, ApiError>, "queryKey" | "queryFn">;

/** `useTool("spaces.list", {})`: one query per tool, space and input. */
export function useTool<N extends ToolName>(
  name: N,
  input: ToolInput<N>,
  options: { space?: string } & QueryExtras<N> = {},
) {
  const client = useApi();
  const { space, ...rest } = options;
  return useQuery<ToolOutput<N>, ApiError>({
    queryKey: toolKey(name, space ?? null, input),
    queryFn: ({ signal }) => client.callTool(name, input, { space, signal }),
    ...rest,
  });
}

type PagedTool =
  | "jobs.recent"
  | "activity.list"
  | "audit.query"
  | "notifications.list"
  | "jobs.list"
  | "automations.runs";
type PageOf<N extends PagedTool> = ToolOutput<N>;

/** Cursor paging for the list tools: `pages.fetchNextPage()` follows `next`. */
export function useToolPages<N extends PagedTool>(
  name: N,
  input: Omit<ToolInput<N>, "cursor">,
  options: { space?: string; enabled?: boolean } = {},
) {
  const client = useApi();
  return useInfiniteQuery<PageOf<N>, ApiError, InfiniteData<PageOf<N>>, QueryKey, string | undefined>({
    queryKey: [...toolKey(name, options.space ?? null, input), "pages"],
    initialPageParam: undefined,
    enabled: options.enabled ?? true,
    queryFn: ({ pageParam, signal }) =>
      client.callTool(name, { ...input, ...(pageParam ? { cursor: pageParam } : {}) } as ToolInput<N>, {
        space: options.space,
        signal,
      }) as Promise<PageOf<N>>,
    getNextPageParam: (last) => (last as { next: string | null }).next ?? undefined,
  });
}

/** A write: `const start = useToolMutation("jobs.start", { space })`, then `start.mutate(input)`. */
export function useToolMutation<N extends ToolName>(
  name: N,
  options: { space?: string } & Omit<
    UseMutationOptions<ToolOutput<N>, ApiError, ToolInput<N>>,
    "mutationFn"
  > = {},
) {
  const client = useApi();
  const { space, ...rest } = options;
  return useMutation<ToolOutput<N>, ApiError, ToolInput<N>>({
    mutationFn: (input) => client.callTool(name, input, { space }),
    ...rest,
  });
}

// ---------- the stream ----------

/** The page's one stream client, for code that subscribes outside a hook's lifetime (the app frame). */
export const useStreamClient = (): StreamClient | null => useContext(StreamContext);

/** How long the page must have been hidden before coming back reconnects the stream (a phone's background). */
const RECONNECT_AFTER_HIDDEN_MS = 30_000;

export function StreamProvider({ client, children }: { client: StreamClient; children: ReactNode }) {
  useEffect(
    () => () => {
      client.close();
    },
    [client],
  );
  // Back from the background, the socket may be dead without having closed: connect again rather than wait.
  useEffect(() => {
    let hiddenAt: number | undefined;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      if (hiddenAt !== undefined && Date.now() - hiddenAt >= RECONNECT_AFTER_HIDDEN_MS) client.reconnect();
      hiddenAt = undefined;
    };
    // The network came back (Wi-Fi rejoined, a VPN reconnected): the old socket is likely gone.
    const onOnline = () => client.reconnect();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [client]);
  return <StreamContext.Provider value={client}>{children}</StreamContext.Provider>;
}

/** The stream's connection state, live. "idle" when there is no stream. */
export function useStreamStatus(): StreamStatus {
  const client = useStreamClient();
  const [status, setStatus] = useState<StreamStatus>(() => client?.currentStatus() ?? "idle");
  useEffect(() => {
    if (!client) return;
    setStatus(client.currentStatus());
    return client.onStatusChange(setStatus);
  }, [client]);
  return status;
}

/** The page's one stream, for topics that send as well as receive (voice). Null outside a StreamProvider. */
export const useStream = () => useContext(StreamContext);

/** Subscribes for as long as the component is mounted; `topic` null means don't. */
export function useStreamTopic(
  topic: Topic | null,
  afterSeq: number | undefined,
  onEvent: (event: unknown) => void,
) {
  const stream = useContext(StreamContext);
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    if (!stream || !topic) return;
    return stream.subscribe(topic, afterSeq, (event) => handler.current(event));
  }, [stream, topic, afterSeq]);
}

/** Rail markers as the stream last told us. They have no tool to read, so the cache only holds what arrived. */
export function useRailMarkers(): RailMarkers {
  const markers = useQuery<RailMarkers>({
    queryKey: RAIL_KEY,
    queryFn: () => ({}),
    enabled: false,
    initialData: {},
  });
  return markers.data;
}

/**
 * Mounted once inside the signed-in shell: it keeps the rail's markers current and patches only the
 * query keys an event touches (one job's row, one space's status), never refetching the world.
 */
export function useWorkspaceStream() {
  const client = useQueryClient();
  useStreamTopic("workspace:appearance", undefined, () => {
    void client.invalidateQueries({ queryKey: ["sign-in", "methods"] });
    void client.invalidateQueries({ queryKey: ["tool", "settings.get"] });
  });
  const stream = useStream();
  // The server replays only non-idle markers when the socket reconnects.
  useEffect(
    () =>
      stream?.onStatusChange((status) => {
        if (status === "open") client.setQueryData<RailMarkers>(RAIL_KEY, {});
      }),
    [client, stream],
  );
  useStreamTopic("workspace:rail", undefined, (event) => {
    const parsed = railMarker.safeParse(event);
    if (!parsed.success) return;
    const { spaceId, ...marker } = parsed.data;
    client.setQueryData<RailMarkers>(RAIL_KEY, (prev) => {
      const cur = prev?.[spaceId];
      if (
        cur &&
        cur.running === marker.running &&
        cur.attention === marker.attention &&
        cur.offline === marker.offline &&
        cur.offlineSince === marker.offlineSince
      )
        return prev;
      return { ...prev, [spaceId]: marker };
    });
  });
}

/** Keeps one space's job list and status live. Mount it where the space is open. */
export function useSpaceStream(spaceId: string | undefined) {
  const client = useQueryClient();
  const api = useApi();
  const jobsTopic = useMemo<Topic | null>(() => (spaceId ? `space:${spaceId}:jobs` : null), [spaceId]);
  const runtimeTopic = useMemo<Topic | null>(() => (spaceId ? `space:${spaceId}:runtime` : null), [spaceId]);

  // The job list's topic doesn't resume (api.md §4): what changed while the stream was down is fetched again, so a
  // job's row never keeps a status it has left.
  const status = useStreamStatus();
  const wasDown = useRef(false);
  useEffect(() => {
    if (status === "reconnecting") wasDown.current = true;
    else if (status === "open" && wasDown.current && spaceId) {
      wasDown.current = false;
      void client.invalidateQueries({ queryKey: ["tool", "jobs.list", spaceId] });
      invalidateJobSearch(client);
    }
  }, [status, spaceId, client]);

  useStreamTopic(jobsTopic, undefined, (event) => {
    const parsed = spaceJobsEvent.safeParse(event);
    if (!spaceId) return;
    // The event carries only the list entry's fields, so a change refetches that space's lists; the
    // stream says which space changed and nothing else is touched.
    if (!parsed.success) {
      void client.invalidateQueries({ queryKey: ["tool", "jobs.list", spaceId] });
    } else if (parsed.data.type === "terminals.changed") {
      // A job's terminal started, changed or ended: the sidebar's terminal rows read again now.
      void client.invalidateQueries({ queryKey: ["tool", "terminal.list", spaceId] });
    } else if (parsed.data.type === "job.deleted") {
      patchJobDeleted(client, spaceId, parsed.data.jobId);
      void client.invalidateQueries({ queryKey: ["tool", "jobs.pins", spaceId] });
    } else {
      patchJobEntry(client, spaceId, parsed.data.job);
      // A job opened lately whose turn just ended: its held thread is caught up, so it opens finished.
      const me = client.getQueryData<{ id: string } | null>(["session"]);
      if (me?.id) refreshSettledThread(api, me.id, spaceId, parsed.data.job.id, parsed.data.job.status);
      // An archived job left the pins on the server; a restore must not find it still pinned here.
      if (parsed.data.job.archivedAt) {
        void client.invalidateQueries({ queryKey: ["tool", "jobs.pins", spaceId] });
      }
    }
  });

  useStreamTopic(runtimeTopic, undefined, (event) => {
    const parsed = spaceRuntimeEvent.safeParse(event);
    if (!parsed.success || !spaceId) return;
    const nextStatus = parsed.data.status;
    client.setQueriesData<{ items: Space[] }>({ queryKey: ["tool", "spaces.list"] }, (prev) => {
      if (!prev) return prev;
      const hit = prev.items.find((s) => s.id === spaceId);
      if (!hit || hit.status === nextStatus) return prev;
      return {
        ...prev,
        items: prev.items.map((s) => (s.id === spaceId ? { ...s, status: nextStatus } : s)),
      };
    });
    client.setQueryData<Space>(toolKey("spaces.get", spaceId, {}), (prev) =>
      prev && prev.status !== nextStatus ? { ...prev, status: nextStatus } : prev,
    );
  });
}

/** The least time between refreshes of a view that asks every space (`jobs.recent`, `director.overview`). */
export const CROSS_SPACE_REFRESH_MS = 5000;

const jobSearchRefresh = new WeakMap<QueryClient, { again: boolean }>();

/**
 * Refresh the cross-space job catalogue and any active conversation search after a job changes. Each refresh asks
 * every space, and running jobs change many times a second, so the first change refreshes at once and the rest
 * share one refresh per window.
 */
export function invalidateJobSearch(client: QueryClient): void {
  const waiting = jobSearchRefresh.get(client);
  if (waiting) {
    waiting.again = true;
    return;
  }
  const state = { again: false };
  jobSearchRefresh.set(client, state);
  void Promise.allSettled([
    client.invalidateQueries({ queryKey: ["tool", "jobs.recent"] }),
    client.invalidateQueries({ queryKey: ["tool", "jobs.search"] }),
  ]).then(() =>
    setTimeout(() => {
      jobSearchRefresh.delete(client);
      if (state.again) invalidateJobSearch(client);
    }, CROSS_SPACE_REFRESH_MS),
  );
}

/** Applies the fields a stream event carries to that job in every cached list; a job not yet listed triggers a refetch. */
export function patchJobEntry(
  client: QueryClient,
  spaceId: string,
  entry: {
    id: string;
    title: string;
    status: string;
    harness: string;
    ownerId?: string | undefined;
    archivedAt: string | null;
    updatedAt?: string | undefined;
    tasks?: Job["tasks"];
  },
): void {
  // Recents order by last activity, which a patch can't know, so the workspace-wide list refetches.
  invalidateJobSearch(client);
  let known = false;
  client.setQueriesData<JobsCache>({ queryKey: ["tool", "jobs.list", spaceId] }, (prev) => {
    if (!jobsInCache(prev).some((j) => j.id === entry.id)) return prev;
    known = true;
    return mapJobsCache(prev, (items) =>
      items.map((j) =>
        j.id === entry.id
          ? {
              ...j,
              title: entry.title,
              status: entry.status as Job["status"],
              harness: entry.harness,
              archivedAt: entry.archivedAt,
              updatedAt: entry.updatedAt && entry.updatedAt > j.updatedAt ? entry.updatedAt : j.updatedAt,
              ...(entry.ownerId ? { ownerId: entry.ownerId } : {}),
              ...(entry.tasks ? { tasks: entry.tasks } : {}),
            }
          : j,
      ),
    );
  });
  if (!known) void client.invalidateQueries({ queryKey: ["tool", "jobs.list", spaceId] });
}

/**
 * Puts a job just started at the top of each of the space's job lists it belongs in (the sidebar's regular rows
 * or its app's, the All jobs page), so its row is in place (the top of the regular rows, never among the pins)
 * before the refetch that settles it.
 */
export function addJobEntry(client: QueryClient, spaceId: string, job: Job): void {
  for (const query of client.getQueryCache().findAll({ queryKey: ["tool", "jobs.list", spaceId] })) {
    if (!jobFitsList(query.queryKey[3] as JobsListInput | undefined, job)) continue;
    client.setQueryData<JobsCache>(query.queryKey, (prev) =>
      prev && !jobsInCache(prev).some((j) => j.id === job.id)
        ? mapJobsCache(prev, (items, page) => (page === 0 ? [job, ...items] : items))
        : prev,
    );
  }
  void client.invalidateQueries({ queryKey: ["tool", "jobs.list", spaceId] });
}

export function patchJobDeleted(client: QueryClient, spaceId: string, jobId: string): void {
  invalidateJobSearch(client);
  client.setQueriesData<JobsCache>({ queryKey: ["tool", "jobs.list", spaceId] }, (prev) =>
    mapJobsCache(prev, (items) => items.filter((j) => j.id !== jobId)),
  );
}
