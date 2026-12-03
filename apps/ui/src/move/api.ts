import { type QueryKey, useMutation, useQuery } from "@tanstack/react-query";
import type { ApiError } from "@turnpanel/api";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/hooks";
import type { MoveInput, MoveOutput, MoveToolName } from "./types";

/**
 * Calls a move tool through the app's client: `callTool`, typed from the definitions in `@turnpanel/api` like every
 * other tool, with the same `POST /api/v1/tools/<name>`, errors and sign-in handling.
 *
 * Only in development (`vite dev`, never a build or a test), `localStorage["turnpanel.dev.fakeMove"] = "1"` answers
 * them from the fake in fake.ts instead, to work on the screens without a second machine. Tests give the fake's
 * `tools` to the test client, and its `postJson` and `getJson` for the setup routes.
 */
export async function callMove<N extends MoveToolName>(
  api: ApiClient,
  name: N,
  input: MoveInput<N>,
): Promise<MoveOutput<N>> {
  if (import.meta.env.DEV && devFakeOn()) {
    const { devFake } = await import("./fake");
    return (await devFake().callTool(name, input)) as MoveOutput<N>;
  }
  return api.callTool(name, input);
}

/** A setup route of the target (section 9): `GET` without a body, `POST` with one. The same development fake. */
export async function setupMoveCall<T>(api: ApiClient, path: string, body?: unknown): Promise<T> {
  if (import.meta.env.DEV && devFakeOn()) {
    const { devFake } = await import("./fake");
    const fake = devFake();
    return (body === undefined ? await fake.getJson(path) : await fake.postJson(path, body)) as T;
  }
  const token = new URLSearchParams(window.location.search).get("token");
  const url = token
    ? `${path}${path.includes("?") ? "&" : "?"}setupToken=${encodeURIComponent(token)}`
    : path;
  return body === undefined ? api.getJson<T>(url) : api.postJson<T>(url, body);
}

function devFakeOn(): boolean {
  if (!import.meta.env.DEV || import.meta.env.MODE === "test") return false;
  try {
    return window.localStorage.getItem("turnpanel.dev.fakeMove") === "1";
  } catch {
    return false;
  }
}

/** Under the same ["tool", name, space, input] keys as every tool, so invalidating by prefix works the same way. */
export const moveKey = (name: MoveToolName, input?: unknown): QueryKey =>
  input === undefined ? ["tool", name, null] : ["tool", name, null, input];

export function useMoveTool<N extends MoveToolName>(
  name: N,
  input: MoveInput<N>,
  options: {
    enabled?: boolean;
    refetchInterval?: number | false | ((data: MoveOutput<N> | undefined) => number | false);
  } = {},
) {
  const api = useApi();
  const { refetchInterval } = options;
  return useQuery<MoveOutput<N>, ApiError>({
    queryKey: moveKey(name, input),
    queryFn: () => callMove(api, name, input),
    enabled: options.enabled ?? true,
    refetchInterval:
      typeof refetchInterval === "function" ? (q) => refetchInterval(q.state.data) : refetchInterval,
  });
}

export function useMoveMutation<N extends MoveToolName>(
  name: N,
  options: {
    onSuccess?: (data: MoveOutput<N>, input: MoveInput<N>) => void;
    onError?: (error: ApiError) => void;
  } = {},
) {
  const api = useApi();
  return useMutation<MoveOutput<N>, ApiError, MoveInput<N>>({
    mutationFn: (input) => callMove(api, name, input),
    onSuccess: options.onSuccess,
    onError: options.onError,
  });
}
