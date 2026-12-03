import { createHash } from "node:crypto";
import type { harnessTools } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import { emailOf } from "./accounts/identity.js";
import { type ClaudeApiModel, claudeApiModels } from "./claude-code/models.js";
import { claudeOAuthUsage } from "./usage.js";

type Window = harnessTools.HarnessUsageWindow;

/** What reading a person's Claude limits came to. `unavailable` means: ask the CLI instead. */
export type ClaudeUsageReading =
  | { kind: "windows"; windows: Window[] }
  | { kind: "expired" }
  | { kind: "rate_limited"; retryAt: Date }
  | { kind: "unavailable" };

/** Beta header Claude Code itself sends to its OAuth endpoints. */
const OAUTH_BETA = "oauth-2025-04-20";
const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
/** A Retry-After further out than this is taken as this, so a bad header can't hide limits for days. */
const RETRY_AFTER_MAX_MS = 6 * 60 * 60_000;

/** `Retry-After` in milliseconds from now: delta-seconds or an HTTP date. Null when absent or unreadable. */
export function retryAfterMs(header: string | null, now: number): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

interface AccountState {
  /** Which token this state belongs to (a hash; the token itself is not kept here). */
  fingerprint: string;
  /** The last answer worth repeating, and when it came. */
  last?: { at: number; reading: ClaudeUsageReading };
  /** No call before this time (epoch ms): Claude asked for a pause. */
  until: number;
  /** Rate limits in a row, for the backoff when no Retry-After came. */
  strikes: number;
  pending?: Promise<ClaudeUsageReading>;
}

/** A profile read that failed for any reason but a refusal is tried again after this. */
const PROFILE_RETRY_MS = 10 * 60_000;
/** How long one account's model list is reused, and how long after a failed read it is left alone. */
const MODELS_FRESH_MS = 10 * 60_000;
const MODELS_RETRY_MS = 60_000;
/** The Models API's version header. */
const API_VERSION = "2023-06-01";

interface ModelListState {
  fingerprint: string;
  rows?: ClaudeApiModel[];
  /** No new read before this time (epoch ms). */
  nextAt: number;
  pending?: Promise<ClaudeApiModel[] | undefined>;
}

/** A field of an object answer, or undefined for anything else. */
const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const fingerprint = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);

/**
 * Reads a person's Claude Code limits from Claude's `/api/oauth/usage` (harnesses.md section 9) with the sign-in
 * TurnPanel keeps for them. The token stays in this server: it is sent only to that endpoint, never returned, and
 * never put in an error or log. Each account is read at most once per `minIntervalMs` however many spaces ask, a 429
 * pauses that account for its Retry-After (or a doubling backoff), and a refused token is read again from the store
 * once before the account counts as expired.
 */
export class ClaudeUsageApi {
  private readonly accounts = new Map<string, AccountState>();
  /** Per account: which token the profile was read for, what it said, and the read under way. */
  private readonly profiles = new Map<
    string,
    { fingerprint: string; email?: string | null; retryAt: number; pending?: Promise<string | null> }
  >();
  private readonly modelLists = new Map<string, ModelListState>();

  constructor(
    private readonly o: {
      config: ServerConfig;
      fetch?: typeof fetch;
      clock?: () => Date;
      minIntervalMs?: number;
      timeoutMs?: number;
    },
  ) {}

  private now(): number {
    return (this.o.clock?.() ?? new Date()).getTime();
  }

  /** `token` reads the person's kept token afresh each time it is called. */
  async read(account: string, token: () => string | undefined): Promise<ClaudeUsageReading> {
    const first = token();
    if (!first) return { kind: "unavailable" };
    const print = fingerprint(first);
    let state = this.accounts.get(account);
    if (!state || state.fingerprint !== print) {
      state = { fingerprint: print, until: 0, strikes: 0 };
      this.accounts.set(account, state);
    }
    const now = this.now();
    if (now < state.until) return { kind: "rate_limited", retryAt: new Date(state.until) };
    if (state.last && now - state.last.at < (this.o.minIntervalMs ?? 60_000)) return state.last.reading;
    if (state.pending) return state.pending;
    const current = state;
    const pending = this.fetchReading(current, first, token).finally(() => {
      current.pending = undefined;
    });
    current.pending = pending;
    return pending;
  }

  /**
   * The email of the Claude account the kept token belongs to (harnesses.md §6, "Account email"): from Claude's
   * `/api/oauth/profile`, else from `/api/claude_cli/bootstrap`, the call Claude Code makes at start-up. The profile
   * needs the `user:profile` grant, which a `setup-token` (how TurnPanel signs Claude Code in) doesn't have: it only
   * grants inference, so for those the start-up call is what names the account. Read once per token: when both
   * answer without an address (or refuse) that is final for that token, and anything else is tried again after a
   * while. Only the address is returned; the answers' other fields and any error body are never kept or logged.
   */
  async email(account: string, token: () => string | undefined): Promise<string | null> {
    const current = token();
    if (!current) return null;
    const print = fingerprint(current);
    let state = this.profiles.get(account);
    if (!state || state.fingerprint !== print) {
      state = { fingerprint: print, retryAt: 0 };
      this.profiles.set(account, state);
    }
    if (state.email !== undefined) return state.email;
    if (state.pending) return state.pending;
    if (this.now() < state.retryAt) return null;
    const own = state;
    const pending = this.fetchEmail(own, current).finally(() => {
      own.pending = undefined;
    });
    own.pending = pending;
    return pending;
  }

  /**
   * The models Anthropic's Models API lists for the kept token (harnesses.md section 3, Models). Read at most once per
   * `MODELS_FRESH_MS` for each account. A failed read keeps offering the last good list; undefined means there is
   * none, so the curated list is used.
   */
  async models(account: string, token: () => string | undefined): Promise<ClaudeApiModel[] | undefined> {
    const current = token();
    if (!current) return undefined;
    const print = fingerprint(current);
    let state = this.modelLists.get(account);
    if (!state || state.fingerprint !== print) {
      state = { fingerprint: print, nextAt: 0 };
      this.modelLists.set(account, state);
    }
    if (this.now() < state.nextAt) return state.rows;
    if (state.pending) return state.pending;
    const own = state;
    const pending = this.fetchModels(own, current).finally(() => {
      own.pending = undefined;
    });
    own.pending = pending;
    return pending;
  }

  private async fetchModels(state: ModelListState, token: string): Promise<ClaudeApiModel[] | undefined> {
    const answer = endpoint("claudeModels", this.o.config);
    if ("off" in answer) return undefined;
    const rows = await this.readModels(answer.url, token);
    if (rows) state.rows = rows;
    state.nextAt = this.now() + (rows ? MODELS_FRESH_MS : MODELS_RETRY_MS);
    return state.rows;
  }

  /** Undefined when the list can't be read or has no models. Error bodies are drained: they can echo the token. */
  private async readModels(url: string, token: string): Promise<ClaudeApiModel[] | undefined> {
    const res = await this.get(url, token, { "anthropic-version": API_VERSION });
    if (!res) return undefined;
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    try {
      const rows = claudeApiModels(await res.json(), this.now());
      return rows.length > 0 ? rows : undefined;
    } catch {
      return undefined;
    }
  }

  private async fetchEmail(
    state: { email?: string | null; retryAt: number },
    token: string,
  ): Promise<string | null> {
    const profile = await this.askEmail("claudeProfile", token, (body) => {
      const account = field(body, "account");
      return emailOf(field(account, "email")) ?? emailOf(field(account, "email_address"));
    });
    if (typeof profile === "object") {
      state.email = profile.email;
      return profile.email;
    }
    const bootstrap = await this.askEmail("claudeBootstrap", token, (body) =>
      emailOf(field(field(body, "oauth_account"), "account_email")),
    );
    if (typeof bootstrap === "object") {
      state.email = bootstrap.email;
      return bootstrap.email;
    }
    if (profile === "answered" && bootstrap === "answered") state.email = null;
    else state.retryAt = this.now() + PROFILE_RETRY_MS;
    return null;
  }

  /**
   * One endpoint's word on the account: its address, `answered` when it refused the token or named no address (it
   * won't say more for this token), or `failed` when it could not be asked (offline, a 5xx, an answer that isn't
   * JSON), worth asking again later. Off (air-gapped) counts as answered, so nothing is retried.
   */
  private async askEmail(
    name: "claudeProfile" | "claudeBootstrap",
    token: string,
    read: (body: unknown) => string | null,
  ): Promise<{ email: string } | "answered" | "failed"> {
    const answer = endpoint(name, this.o.config);
    if ("off" in answer) return "answered";
    const res = await this.get(answer.url, token);
    if (!res) return "failed";
    if (!res.ok) {
      // Error bodies are drained, never read: they can echo the token.
      await res.body?.cancel().catch(() => {});
      return res.status === 401 || res.status === 403 ? "answered" : "failed";
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return "failed";
    }
    const email = read(body);
    return email ? { email } : "answered";
  }

  private async get(
    url: string,
    token: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response | undefined> {
    try {
      return await (this.o.fetch ?? fetch)(url, {
        headers: {
          authorization: `Bearer ${token}`,
          "anthropic-beta": OAUTH_BETA,
          accept: "application/json",
          "user-agent": "TurnPanel",
          ...extraHeaders,
        },
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000),
      });
    } catch {
      return undefined;
    }
  }

  private async fetchReading(
    state: AccountState,
    first: string,
    token: () => string | undefined,
  ): Promise<ClaudeUsageReading> {
    const answer = endpoint("claudeUsage", this.o.config);
    if ("off" in answer) return { kind: "unavailable" };
    // Error bodies are drained, never read into messages: they can echo the token.
    const drain = (res: Response) => res.body?.cancel().catch(() => {});
    let res = await this.get(answer.url, first);
    if (!res) return { kind: "unavailable" };
    if (res.status === 401 || res.status === 403) {
      // The person may have signed in again since: read the kept token once more before giving up on it.
      const again = token();
      if (again && again !== first) {
        await drain(res);
        res = await this.get(answer.url, again);
        if (!res) return { kind: "unavailable" };
      }
    }
    const now = this.now();
    if (res.status === 401) {
      await drain(res);
      const reading: ClaudeUsageReading = { kind: "expired" };
      state.last = { at: now, reading };
      return reading;
    }
    if (res.status === 429) {
      await drain(res);
      state.strikes += 1;
      const backoff = Math.min(BACKOFF_START_MS * 2 ** (state.strikes - 1), BACKOFF_MAX_MS);
      const asked = retryAfterMs(res.headers.get("retry-after"), now);
      const wait = Math.min(Math.max(asked ?? backoff, 1000), RETRY_AFTER_MAX_MS);
      state.until = now + wait;
      return { kind: "rate_limited", retryAt: new Date(state.until) };
    }
    if (!res.ok) {
      // 403 (a token without the profile grant), 5xx and anything new: the CLI may still know.
      await drain(res);
      return { kind: "unavailable" };
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { kind: "unavailable" };
    }
    state.strikes = 0;
    const windows = claudeOAuthUsage(body);
    // An answer whose shape changed past recognition is not cached: the CLI is asked instead.
    if (windows.length === 0) return { kind: "unavailable" };
    const reading: ClaudeUsageReading = { kind: "windows", windows };
    state.last = { at: now, reading };
    return reading;
  }
}
