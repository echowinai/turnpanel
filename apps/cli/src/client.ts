import { ApiError, ERROR_CODES, type ErrorCode, isId } from "@turnpanel/api";
import { UsageError } from "./errors.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ToolListing {
  name: string;
  description: string;
  scope: "space" | "workspace";
  access: string;
  inputSchema: unknown;
}

const STATUS_CODE: Record<number, ErrorCode> = {
  400: "invalid_input",
  401: "unauthenticated",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "quota_exceeded",
  429: "rate_limited",
  500: "internal",
  503: "unavailable",
};

/** The one HTTP client for the API: sets the CLI's headers and turns every failure into an ApiError. */
export class ApiClient {
  constructor(
    readonly url: string,
    private readonly token: string | undefined,
    private readonly version: string,
    private readonly fetchImpl: FetchLike,
  ) {}

  /** The headers a WebSocket to the server needs: the same credential and client name as every request. */
  socketHeaders(): Record<string, string> {
    return {
      "x-turnpanel-client": "cli",
      "user-agent": `turnpanel-cli/${this.version}`,
      ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
    };
  }

  /** Sends one request and returns the status and parsed body without judging it. */
  async requestRaw(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Promise<{ ok: boolean; status: number; statusText: string; body: unknown }> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-turnpanel-client": "cli",
      "user-agent": `turnpanel-cli/${this.version}`,
    };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}${path}`, init);
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      throw new ApiError(
        "unavailable",
        `Can't reach ${this.url} (${why}). Check the address, or set TURNPANEL_URL.`,
      );
    }
    const text = await res.text();
    let parsed: unknown = text === "" ? null : text;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // Leave the raw text: a proxy's error page, say.
      }
    }
    return { ok: res.ok, status: res.status, statusText: res.statusText, body: parsed };
  }

  async request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const res = await this.requestRaw(method, path, body);
    if (res.ok) return res.body;
    throw errorFrom(res.status, res.statusText, res.body);
  }

  /**
   * What this credential may call. With a space, or inside one (a job's or run's token), that includes the space's
   * own tools: its integrations (`int.<connection>.<tool>`) and its apps' tools.
   */
  async listTools(space?: string): Promise<ToolListing[]> {
    const path = space ? `/api/v1/spaces/${encodeURIComponent(space)}/tools` : "/api/v1/tools";
    const body = (await this.request("GET", path)) as { items?: ToolListing[] } | null;
    return body?.items ?? [];
  }

  async callTool(
    name: string,
    input: unknown,
    scope: "space" | "workspace",
    space: string | undefined,
  ): Promise<unknown> {
    const path =
      scope === "space" && space
        ? `/api/v1/spaces/${encodeURIComponent(space)}/tools/${encodeURIComponent(name)}`
        : `/api/v1/tools/${encodeURIComponent(name)}`;
    return this.request("POST", path, input);
  }

  /** `--space <id|name>`: ids pass through, names are looked up with spaces.list. */
  async resolveSpace(idOrName: string): Promise<string> {
    if (isId("space", idOrName)) return idOrName;
    const out = (await this.callTool("spaces.list", {}, "workspace", undefined)) as {
      items?: { id: string; name: string }[];
    } | null;
    const items = out?.items ?? [];
    const exact = items.filter((s) => s.name === idOrName);
    const matches =
      exact.length > 0 ? exact : items.filter((s) => s.name.toLowerCase() === idOrName.toLowerCase());
    if (matches.length === 1 && matches[0]) return matches[0].id;
    if (matches.length > 1) {
      throw new UsageError(
        `More than one space is named "${idOrName}". Use its id instead: ${matches.map((s) => s.id).join(", ")}.`,
      );
    }
    throw new UsageError(
      `No space named "${idOrName}" that this credential can reach. Run: turnpanel spaces list`,
    );
  }
}

function errorFrom(status: number, statusText: string, body: unknown): ApiError {
  if (typeof body === "object" && body !== null && "code" in body && "message" in body) {
    const b = body as { code: unknown; message: unknown; details?: unknown };
    const known = (ERROR_CODES as readonly unknown[]).includes(b.code);
    const details =
      typeof b.details === "object" && b.details !== null
        ? (b.details as Record<string, unknown>)
        : undefined;
    return new ApiError(known ? (b.code as ErrorCode) : "internal", String(b.message), details);
  }
  const code = STATUS_CODE[status] ?? (status >= 500 ? "unavailable" : "internal");
  return new ApiError(code, `The server answered ${status} ${statusText}. Check the address, or try again.`);
}
