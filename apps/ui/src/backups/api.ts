import { type QueryClient, type QueryKey, useMutation, useQuery } from "@tanstack/react-query";
import type { ApiError } from "@turnpanel/api";
import type { ApiClient } from "../api/client";
import { useApi } from "../api/hooks";
import type { BackupInput, BackupOutput, BackupToolName } from "./types";

/**
 * Calls a backups tool through the app's client: `callTool`, typed from the definitions in `@turnpanel/api` like
 * every other tool, with the same `POST /api/v1/tools/<name>`, errors and sign-in handling.
 *
 * Only in development (`vite dev`, never a build or a test), `localStorage["turnpanel.dev.fakeBackups"] = "1"`
 * answers them from the fake in fake.ts instead, to work on the screens without a bucket. Tests give the fake's
 * handlers to the test client instead (testing/harness.tsx).
 */
export async function callBackups<N extends BackupToolName>(
  api: ApiClient,
  name: N,
  input: BackupInput<N>,
): Promise<BackupOutput<N>> {
  if (import.meta.env.DEV && devFakeOn()) {
    const { devFake } = await import("./fake");
    return (await devFake().callTool(name, input)) as BackupOutput<N>;
  }
  return api.callTool(name, input);
}

/** A setup route (section 7.4): `GET` without a body, `POST` with one. The same development fake. */
export async function setupRestoreCall<T>(api: ApiClient, path: string, body?: unknown): Promise<T> {
  if (import.meta.env.DEV && devFakeOn()) {
    const { devFake } = await import("./fake");
    const fake = devFake();
    return (body === undefined ? await fake.getJson(path) : await fake.postJson(path, body)) as T;
  }
  return body === undefined ? api.getJson<T>(path) : api.postJson<T>(path, body);
}

function devFakeOn(): boolean {
  if (!import.meta.env.DEV || import.meta.env.MODE === "test") return false;
  try {
    return window.localStorage.getItem("turnpanel.dev.fakeBackups") === "1";
  } catch {
    return false;
  }
}

/** Under the same ["tool", name, space, input] keys as every tool, so invalidating by prefix works the same way. */
export const backupsKey = (name: BackupToolName, input?: unknown): QueryKey =>
  input === undefined ? ["tool", name, null] : ["tool", name, null, input];

export function useBackups<N extends BackupToolName>(
  name: N,
  input: BackupInput<N>,
  options: {
    enabled?: boolean;
    refetchInterval?: number | false | ((data: BackupOutput<N> | undefined) => number | false);
  } = {},
) {
  const api = useApi();
  const { refetchInterval } = options;
  return useQuery<BackupOutput<N>, ApiError>({
    queryKey: backupsKey(name, input),
    queryFn: () => callBackups(api, name, input),
    enabled: options.enabled ?? true,
    refetchInterval:
      typeof refetchInterval === "function" ? (q) => refetchInterval(q.state.data) : refetchInterval,
  });
}

export function useBackupsMutation<N extends BackupToolName>(
  name: N,
  options: {
    onSuccess?: (data: BackupOutput<N>, input: BackupInput<N>) => void;
    onError?: (error: ApiError) => void;
  } = {},
) {
  const api = useApi();
  return useMutation<BackupOutput<N>, ApiError, BackupInput<N>>({
    mutationFn: (input) => callBackups(api, name, input),
    onSuccess: options.onSuccess,
    onError: options.onError,
  });
}

/** After a write: every backups query reads again (targets, plans, runs and restore points depend on each other). */
export function refreshBackups(client: QueryClient): void {
  void client.invalidateQueries({
    predicate: (q) => typeof q.queryKey[1] === "string" && q.queryKey[1].startsWith("backups."),
  });
}
