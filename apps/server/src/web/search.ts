import { ApiError, accountTools, type webTools } from "@turnpanel/api";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import { createSafeFetch } from "./safe-fetch.js";
import type { WebSettingsStore } from "./settings.js";

type ByokSearchProvider = webTools.ByokSearchProvider;

export interface SearchRequest {
  query: string;
  recency: "day" | "week" | "month" | "any";
  site?: string;
  max: number;
}

/** The one result shape, whatever the provider (web.md §2). */
export interface SearchResult {
  answer?: string;
  results: { title: string; url: string; snippet: string; publishedAt?: string }[];
  provider: string;
}

/** The account connection's `features.webSearch` readout (config-and-air-gap.md §4). */
export type WebSearchReadout =
  | {
      available: true;
      /** The account's search allowance, when the readout gives one. */
      allowance?: { usedPct: number; resetAtUtc: string; limited: boolean; tier: string };
    }
  | { available: false; reason: string };

export interface WebAccount {
  /** The last readout. The account module refreshes it every 10 minutes and keeps it for 24 hours offline. */
  webSearch(): WebSearchReadout;
  /** The account token, a workspace secret used only here, broker-side. */
  deviceToken(): Promise<string | undefined>;
}

export const PROVIDER_LABELS: Record<ByokSearchProvider | "turnpanel", string> = {
  turnpanel: "TurnPanel",
  brave: "Brave Search",
  tavily: "Tavily",
  exa: "Exa",
  searxng: "SearXNG",
  gemini: "Gemini with grounding",
};

export type Resolved =
  | { provider: "turnpanel" }
  | { provider: ByokSearchProvider; credential: string }
  | { provider: "none"; reason: string };

interface ProviderCall {
  req: SearchRequest;
  credential: string;
  fetch: typeof fetch;
  baseUrl: string;
}

const FRESHNESS = { day: "pd", week: "pw", month: "pm" } as const;
const SINCE_DAYS = { day: 1, week: 7, month: 31 } as const;

function withSite(req: SearchRequest): string {
  return req.site ? `${req.query} site:${req.site}` : req.query;
}

async function json(res: Response, who: string): Promise<Record<string, unknown>> {
  if (res.status === 401 || res.status === 403) {
    throw new ApiError("unavailable", `${who} refused the key (${res.status}). Check it in Settings, Web.`);
  }
  if (res.status === 429) {
    throw new ApiError("rate_limited", `${who} says the key is out of searches for now. Try again later.`);
  }
  if (!res.ok) throw new ApiError("unavailable", `${who} answered ${res.status}. Try again later.`);
  return (await res.json()) as Record<string, unknown>;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
const clip = (s: string): string => (s.length > 400 ? `${s.slice(0, 397)}...` : s);

async function brave(c: ProviderCall): Promise<SearchResult> {
  const url = new URL(`${c.baseUrl}/web/search`);
  url.searchParams.set("q", withSite(c.req));
  url.searchParams.set("count", String(c.req.max));
  if (c.req.recency !== "any") url.searchParams.set("freshness", FRESHNESS[c.req.recency]);
  const body = await json(
    await c.fetch(url, { headers: { "x-subscription-token": c.credential, accept: "application/json" } }),
    "Brave Search",
  );
  const web = (body.web ?? {}) as Record<string, unknown>;
  return {
    provider: "brave",
    results: list(web.results)
      .slice(0, c.req.max)
      .map((r) => ({
        title: str(r.title),
        url: str(r.url),
        snippet: clip(str(r.description).replace(/<[^>]+>/g, "")),
        ...(str(r.page_age) ? { publishedAt: str(r.page_age) } : {}),
      })),
  };
}

async function tavily(c: ProviderCall): Promise<SearchResult> {
  const body = await json(
    await c.fetch(`${c.baseUrl}/search`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${c.credential}` },
      body: JSON.stringify({
        query: c.req.query,
        max_results: c.req.max,
        include_answer: true,
        ...(c.req.recency !== "any" ? { time_range: c.req.recency } : {}),
        ...(c.req.site ? { include_domains: [c.req.site] } : {}),
      }),
    }),
    "Tavily",
  );
  return {
    provider: "tavily",
    ...(str(body.answer) ? { answer: str(body.answer) } : {}),
    results: list(body.results)
      .slice(0, c.req.max)
      .map((r) => ({
        title: str(r.title),
        url: str(r.url),
        snippet: clip(str(r.content)),
        ...(str(r.published_date) ? { publishedAt: str(r.published_date) } : {}),
      })),
  };
}

async function exa(c: ProviderCall, now: Date): Promise<SearchResult> {
  const since =
    c.req.recency === "any"
      ? undefined
      : new Date(now.getTime() - SINCE_DAYS[c.req.recency] * 86_400_000).toISOString();
  const body = await json(
    await c.fetch(`${c.baseUrl}/search`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": c.credential },
      body: JSON.stringify({
        query: c.req.query,
        numResults: c.req.max,
        contents: { text: { maxCharacters: 500 } },
        ...(since ? { startPublishedDate: since } : {}),
        ...(c.req.site ? { includeDomains: [c.req.site] } : {}),
      }),
    }),
    "Exa",
  );
  return {
    provider: "exa",
    results: list(body.results)
      .slice(0, c.req.max)
      .map((r) => ({
        title: str(r.title),
        url: str(r.url),
        snippet: clip(str(r.text)),
        ...(str(r.publishedDate) ? { publishedAt: str(r.publishedDate) } : {}),
      })),
  };
}

async function searxng(c: ProviderCall): Promise<SearchResult> {
  const url = new URL("search", c.credential.endsWith("/") ? c.credential : `${c.credential}/`);
  url.searchParams.set("q", withSite(c.req));
  url.searchParams.set("format", "json");
  if (c.req.recency !== "any") url.searchParams.set("time_range", c.req.recency);
  const body = await json(
    await c.fetch(url, { headers: { accept: "application/json" } }),
    "Your SearXNG instance",
  );
  return {
    provider: "searxng",
    results: list(body.results)
      .slice(0, c.req.max)
      .map((r) => ({
        title: str(r.title),
        url: str(r.url),
        snippet: clip(str(r.content)),
        ...(str(r.publishedDate) ? { publishedAt: str(r.publishedDate) } : {}),
      })),
  };
}

/** Gemini's generateContent with Google Search grounding (web.md §2). */
export function geminiResult(body: Record<string, unknown>, provider: string, max: number): SearchResult {
  const candidate = list(body.candidates)[0] ?? {};
  const parts = list((candidate.content as Record<string, unknown> | undefined)?.parts);
  const answer = parts
    .map((p) => str(p.text))
    .join("")
    .trim();
  const meta = (candidate.groundingMetadata ?? {}) as Record<string, unknown>;
  const supports = list(meta.groundingSupports);
  const results = list(meta.groundingChunks).flatMap((chunk, index) => {
    const web = (chunk.web ?? {}) as Record<string, unknown>;
    if (!str(web.uri)) return [];
    const support = supports.find(
      (s) => Array.isArray(s.groundingChunkIndices) && (s.groundingChunkIndices as number[]).includes(index),
    );
    const segment = (support?.segment ?? {}) as Record<string, unknown>;
    return [{ title: str(web.title) || str(web.uri), url: str(web.uri), snippet: clip(str(segment.text)) }];
  });
  return { provider, ...(answer ? { answer } : {}), results: results.slice(0, max) };
}

function geminiBody(req: SearchRequest): string {
  const hint = req.recency === "any" ? "" : ` Prefer sources from the past ${req.recency}.`;
  return JSON.stringify({
    contents: [{ role: "user", parts: [{ text: `${withSite(req)}${hint}` }] }],
    tools: [{ google_search: {} }],
  });
}

async function gemini(c: ProviderCall): Promise<SearchResult> {
  const body = await json(
    await c.fetch(`${c.baseUrl}/models/gemini-2.5-flash:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": c.credential },
      body: geminiBody(c.req),
    }),
    "Gemini",
  );
  return geminiResult(body, "gemini", c.req.max);
}

export interface WebSearchOptions {
  config: () => ServerConfig;
  account: WebAccount;
  /** TurnPanel's own search is the add-on's (addon.md §6). */
  addon: AddonClient;
  settings: WebSettingsStore;
  /** For the providers' fixed hosts. Defaults to the global fetch. */
  fetch?: typeof fetch;
  clock?: () => Date;
}

/** web.search: picks the provider for a space and normalises what it returns (web.md §2). */
export class WebSearch {
  private readonly fetcher: typeof fetch;
  constructor(private readonly o: WebSearchOptions) {
    this.fetcher = o.fetch ?? fetch;
  }

  /** The provider a space uses now, or why there is none. */
  resolve(spaceId: string): Resolved {
    if (this.o.config().values.airGap) {
      return { provider: "none", reason: "This organization is air-gapped, so search can't reach outside." };
    }
    const own = this.o.settings.space(spaceId);
    if (own) {
      if (own.provider === "none")
        return { provider: "none", reason: "A space admin turned search off for this space." };
      if (own.provider === "turnpanel") return this.turnpanel();
      const name = own.provider.slice("byok:".length) as ByokSearchProvider;
      const credential = own.secretId ? this.o.settings.spaceCredential(spaceId, own.secretId) : undefined;
      return credential
        ? { provider: name, credential }
        : {
            provider: "none",
            reason: `The key for ${PROVIDER_LABELS[name]} is missing. A space admin can add it in Settings, Web.`,
          };
    }
    const ws = this.o.settings.workspace();
    if (ws.allowedSpaces !== "all" && !ws.allowedSpaces.includes(spaceId)) {
      return { provider: "none", reason: "An organization admin hasn't let this space use web search." };
    }
    if (ws.provider === "none")
      return { provider: "none", reason: "Web search is turned off for this organization." };
    if (ws.provider === "turnpanel") return this.turnpanel();
    const name = ws.provider.slice("byok:".length) as ByokSearchProvider;
    const credential = this.o.settings.workspaceCredential(name);
    return credential
      ? { provider: name, credential }
      : {
          provider: "none",
          reason: `The key for ${PROVIDER_LABELS[name]} is missing. An organization admin can add it in Settings, Web.`,
        };
  }

  private turnpanel(): Resolved {
    if (this.o.addon.presence() === "absent") return { provider: "none", reason: accountTools.ADDON_MISSING };
    const readout = this.o.account.webSearch();
    if (!readout.available) {
      return {
        provider: "none",
        reason: `TurnPanel search isn't available: ${readout.reason.replaceAll("_", " ")}.`,
      };
    }
    return { provider: "turnpanel" };
  }

  /** Whether `web.search` should be offered to harnesses in this space at all. */
  available(spaceId: string): boolean {
    return this.resolve(spaceId).provider !== "none";
  }

  async search(spaceId: string, req: SearchRequest): Promise<SearchResult> {
    const chosen = this.resolve(spaceId);
    if (chosen.provider === "none") {
      if (this.o.config().values.airGap) throw new ApiError("unavailable_in_air_gap", chosen.reason);
      throw new ApiError(
        "unavailable",
        `${chosen.reason} Use your harness's built-in web search if it has one. No API key is required for harness search.`,
      );
    }
    if (chosen.provider === "turnpanel") return this.viaTurnPanel(req);

    const names = {
      brave: "searchBrave",
      tavily: "searchTavily",
      exa: "searchExa",
      gemini: "searchGemini",
    } as const;
    if (chosen.provider === "searxng") {
      // The admin's own instance, often on their network: its host is allowed, nothing else is.
      const host = new URL(chosen.credential).hostname;
      const safe = createSafeFetch({ allowHost: (h) => h === host });
      return searxng({ req, credential: chosen.credential, fetch: safe as typeof fetch, baseUrl: "" });
    }
    const answer = endpoint(names[chosen.provider], this.o.config());
    if ("off" in answer) {
      throw new ApiError(
        "unavailable_in_air_gap",
        `${PROVIDER_LABELS[chosen.provider]} needs the internet, and this organization is air-gapped.`,
      );
    }
    const call: ProviderCall = {
      req,
      credential: chosen.credential,
      fetch: this.fetcher,
      baseUrl: answer.url,
    };
    switch (chosen.provider) {
      case "brave":
        return brave(call);
      case "tavily":
        return tavily(call);
      case "exa":
        return exa(call, (this.o.clock ?? (() => new Date()))());
      case "gemini":
        return gemini(call);
    }
  }

  private async viaTurnPanel(req: SearchRequest): Promise<SearchResult> {
    if (this.o.config().values.airGap) {
      throw new ApiError(
        "unavailable_in_air_gap",
        "TurnPanel search needs the internet, and this organization is air-gapped.",
      );
    }
    const readout = this.o.account.webSearch();
    if (!readout.available) throw new ApiError("unavailable", "TurnPanel search isn't available right now.");
    if (readout.allowance?.limited) throw quotaError(readout.allowance.resetAtUtc);
    const token = await this.o.account.deviceToken();
    if (!token) {
      throw new ApiError(
        "unavailable",
        "This organization isn't connected to a TurnPanel account. Connect it in Settings, Account.",
      );
    }
    try {
      const answer = await this.o.addon.webSearch(token, {
        query: req.query,
        maxResults: req.max,
        ...(req.recency !== "any" ? { freshness: req.recency } : {}),
        ...(req.site ? { site: req.site } : {}),
      });
      return {
        provider: "turnpanel",
        ...(answer.answer ? { answer: answer.answer } : {}),
        results: (answer.results ?? []).slice(0, req.max).map((r) => ({
          title: str(r.title),
          url: str(r.url),
          snippet: clip(str(r.snippet)),
          ...(str(r.published) ? { publishedAt: str(r.published) } : {}),
        })),
      };
    } catch (err) {
      // The allowance ran out at TurnPanel's end: the add-on answers rate_limited with the reset time.
      if (err instanceof ApiError && err.code === "rate_limited") {
        const reset = err.details?.resetAtUtc;
        throw quotaError(
          typeof reset === "string" ? reset : (readout.allowance?.resetAtUtc ?? "the next day"),
        );
      }
      throw err;
    }
  }
}

function quotaError(resetAtUtc: string): ApiError {
  return new ApiError(
    "quota_exceeded",
    `The search allowance is used up. It resets at ${resetAtUtc}. Use your harness's built-in search if available, or try again after that.`,
    { resetAtUtc },
  );
}
