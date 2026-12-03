import { ApiError, apiErrorBody, type ErrorCode } from "@turnpanel/api";
import { type ToolInput, type ToolName, type ToolOutput, uiTools } from "./tools";

export { ApiError };

export interface CallOptions {
  /** The space a space tool acts on. It goes in the path, never in the input (api.md §5). */
  space?: string;
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  fetch?: typeof fetch;
  /** Prefix for every path; empty in the browser, where the page and the API share an origin. */
  baseUrl?: string;
}

/** Used only when a body isn't one of ours (a proxy's error page, an empty reply). */
const CODE_BY_STATUS: Record<number, ErrorCode> = {
  400: "invalid_input",
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "quota_exceeded",
  429: "rate_limited",
  500: "internal",
};

export function toolPath(name: string, space?: string): string {
  const tool = encodeURIComponent(name);
  return space ? `/api/v1/spaces/${encodeURIComponent(space)}/tools/${tool}` : `/api/v1/tools/${tool}`;
}

/** Turns a failed response into the one error type every surface shares (api.md §8). */
export async function errorFromResponse(res: Response): Promise<ApiError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  const parsed = apiErrorBody.safeParse(body);
  if (parsed.success) return new ApiError(parsed.data.code, parsed.data.message, parsed.data.details);
  const code = CODE_BY_STATUS[res.status] ?? (res.status >= 500 ? "unavailable" : "internal");
  // Better Auth answers with its own `{ code, message }` shape; its message is already plain words.
  const own = typeof body === "object" && body !== null ? (body as { message?: unknown }).message : undefined;
  if (typeof own === "string" && own.length > 0) return new ApiError(code, own);
  return new ApiError(
    code,
    res.status >= 500
      ? "TurnPanel didn't answer properly. Try again in a moment."
      : `The request failed (${res.status}). Try again, and if it keeps happening, report a problem from the Health page.`,
  );
}

export function createApiClient(options: ApiClientOptions = {}) {
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const baseUrl = options.baseUrl ?? "";

  async function callTool<N extends ToolName>(
    name: N,
    input: ToolInput<N>,
    call: CallOptions = {},
  ): Promise<ToolOutput<N>> {
    if (uiTools[name].scope === "space" && !call.space) {
      throw new Error(`${name} acts on one space: pass { space }.`);
    }
    let res: Response;
    try {
      res = await doFetch(baseUrl + toolPath(name, call.space), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(input ?? {}),
        signal: call.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      throw new ApiError("unavailable", "Can't reach TurnPanel. Check that it's running, then try again.");
    }
    if (!res.ok) throw await errorFromResponse(res);
    return (await res.json()) as ToolOutput<N>;
  }

  /** A JSON call to a route that isn't a tool (Better Auth, setup). Same error handling as tools. */
  async function postJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(baseUrl + path, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body ?? {}),
        signal,
      });
    } catch {
      throw new ApiError("unavailable", "Can't reach TurnPanel. Check that it's running, then try again.");
    }
    if (!res.ok) throw await errorFromResponse(res);
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(baseUrl + path, {
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal,
      });
    } catch {
      throw new ApiError("unavailable", "Can't reach TurnPanel. Check that it's running, then try again.");
    }
    if (!res.ok) throw await errorFromResponse(res);
    const text = await res.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  return { callTool, postJson, getJson };
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** The browser's client. Tests build their own with a fake `fetch`. */
export const api: ApiClient = createApiClient();
export const callTool = api.callTool;
