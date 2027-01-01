import { ApiError, modelTools } from "@turnpanel/api";
import { ENDPOINTS, type EndpointName, endpoint, type ServerConfig } from "@turnpanel/config";
import type { z } from "zod";
import type { ModelStore, ProviderHeaderRow, ProviderKind, ProviderModel, ProviderRow } from "./store.js";

type ProviderInfo = modelTools.ProviderInfo;
type HeaderInput = z.input<typeof modelTools.providerHeaderInput>;
type ModelInput = z.input<typeof modelTools.providersSet.input>["models"] extends (infer M)[] | undefined
  ? M
  : never;

/** Where a secret lives: the workspace's secrets or one space's (secrets.md §1). */
export type SecretScope = { kind: "workspace" } | { kind: "space"; spaceId: string };

/**
 * What the secrets module implements for the model manager. `get` returns the value for broker-only use:
 * the model endpoint puts it in an outgoing request header and nowhere else. Nothing here ever returns a
 * value to a person, a job or a log.
 */
export interface ProviderSecretStore {
  get(name: string, scope: SecretScope): Promise<string | undefined>;
  /** Creates or replaces. Delivery mode is broker-only. */
  set(name: string, scope: SecretScope, value: string, by: string): Promise<void>;
  delete(name: string, scope: SecretScope): Promise<void>;
  has(name: string, scope: SecretScope): Promise<boolean>;
}

const DEFAULT_ENDPOINT: Record<Exclude<ProviderKind, "openai_compatible">, EndpointName> = {
  anthropic: "providerAnthropic",
  openrouter: "providerOpenRouter",
  google: "providerGoogle",
};

export const secretNameFor = (provider: string) => `models.provider.${provider}`;
const headerSecretName = (provider: string, header: string) =>
  `${secretNameFor(provider)}.header.${header.toLowerCase()}`;

/** A model id alone, or settings without the defaults filled in, as a complete model. */
export function providerModelOf(m: ModelInput | ProviderModel): ProviderModel {
  return modelTools.providerModel.parse(typeof m === "string" ? { id: m } : m);
}

const PI_PRESETS = [
  {
    endpoint: "providerPollinations",
    name: "pollinations",
    label: "Pollinations Classic",
    kind: "openai_compatible",
    model: providerModelOf({ id: "openai-fast", contextLength: 4096, maxOutputTokens: 1500 }),
  },
  {
    endpoint: "providerOpenRouter",
    name: "openrouter-free",
    label: "OpenRouter Free",
    kind: "openrouter",
    model: providerModelOf("openrouter/free"),
    keyUrl: "https://openrouter.ai/keys",
  },
  {
    endpoint: "providerNvidia",
    name: "nvidia",
    label: "NVIDIA NIM",
    kind: "openai_compatible",
    model: providerModelOf("nvidia/nemotron-3.5-lightning-30b-a3b"),
    keyUrl: "https://build.nvidia.com/nvidia/nemotron-3.5-lightning-30b-a3b",
  },
  {
    endpoint: "providerGroq",
    name: "groq-oss",
    label: "Groq",
    kind: "openai_compatible",
    model: providerModelOf({ id: "openai/gpt-oss-120b", contextLength: 131072 }),
    keyUrl: "https://console.groq.com/keys",
  },
] as const;

export interface Upstream {
  provider: ProviderRow;
  /** The model name the provider knows it by. */
  model: string;
  /** The model's settings; the defaults for an id the admin didn't list. */
  settings: ProviderModel;
  baseUrl: string;
  headers: Record<string, string>;
  /** Values to keep out of anything shown: the key and secret header values. */
  secrets: string[];
}

/** Where a discovery or test goes, with its key and headers. Broker-only. */
interface Target {
  baseUrl: string;
  headers: Record<string, string>;
  secrets: string[];
}

export interface ProviderServiceOptions {
  fetch?: typeof fetch;
  /** How long a discovery or test step may take. */
  timeoutMs?: number;
  clock?: () => Date;
}

/** Hides every secret value in text that is about to be shown or logged. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 4) out = out.split(s).join("[hidden]");
  return out;
}

/**
 * Bring-your-own model providers (models.md §1): OpenAI-compatible endpoints, Anthropic, OpenRouter and
 * Google, with their keys and secret headers held as workspace or space secrets. Those values reach the
 * provider only from here, never a job, a VM, a log or the client.
 */
export class ProviderService {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly clock: () => Date;

  constructor(
    private readonly store: ModelStore,
    private readonly secrets: ProviderSecretStore,
    private readonly config: () => ServerConfig,
    options: ProviderServiceOptions = {},
  ) {
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.clock = options.clock ?? (() => new Date());
  }

  private scopeOf(row: { spaceId?: string | null }): SecretScope {
    return row.spaceId ? { kind: "space", spaceId: row.spaceId } : { kind: "workspace" };
  }

  /** The base address the provider kind uses unless the admin gave one; off in air-gapped mode. */
  defaultBase(kind: ProviderKind): string | undefined {
    if (kind === "openai_compatible") return undefined;
    const answer = endpoint(DEFAULT_ENDPOINT[kind], this.config());
    return "url" in answer ? answer.url : undefined;
  }

  async info(row: ProviderRow): Promise<ProviderInfo> {
    const scope = this.scopeOf(row);
    return {
      id: row.id,
      name: row.name,
      ...(row.label ? { label: row.label } : {}),
      kind: row.kind,
      baseUrl: row.baseUrl,
      spaceId: row.spaceId,
      allowedSpaces: row.allowedSpaces,
      models: row.models,
      headers: await Promise.all(
        row.headers.map(async (h) =>
          h.secret
            ? {
                name: h.name,
                secret: true,
                hasValue: await this.secrets.has(headerSecretName(row.name, h.name), scope),
              }
            : { name: h.name, secret: false, value: h.value ?? "", hasValue: Boolean(h.value) },
        ),
      ),
      responsesApi: row.responsesApi,
      hasKey: row.keyed && (await this.secrets.has(row.secretName, scope)),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastUsedAt: row.lastUsedAt,
    };
  }

  async list(): Promise<ProviderInfo[]> {
    return Promise.all(this.store.listProviders().map((r) => this.info(r)));
  }

  /** Only advertise online presets while the node permits their destinations. */
  presets() {
    return PI_PRESETS.flatMap(({ endpoint: id, ...preset }) => {
      const base = endpoint(id, this.config());
      return "url" in base ? [{ ...preset, baseUrl: base.url }] : [];
    });
  }

  private onlineAllowed(base: string) {
    const host = new URL(base).hostname.replace(/\.$/, "");
    return PI_PRESETS.every(
      ({ endpoint: id }) =>
        host !== new URL(ENDPOINTS[id].url).hostname || "url" in endpoint(id, this.config()),
    );
  }

  private checkBase(base: string | undefined, kind: ProviderKind): string {
    if (!base) {
      throw kind === "openai_compatible"
        ? new ApiError(
            "invalid_input",
            "An OpenAI-compatible provider needs its base address, such as https://llm.example.org/v1.",
          )
        : new ApiError(
            "unavailable_in_air_gap",
            `${kind} is an online provider, and this organization makes no outside calls. Use an OpenAI-compatible endpoint inside your network instead.`,
          );
    }
    const url = new URL(base);
    if (!this.onlineAllowed(base))
      throw new ApiError("unavailable_in_air_gap", "This online model provider is disabled.");
    if (url.username || url.password) {
      throw new ApiError("invalid_input", "Put the key in the key field, not in the address.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new ApiError("invalid_input", "The base address must start with https:// or http://.");
    }
    return base.replace(/\/+$/, "");
  }

  async set(
    input: {
      name: string;
      label?: string;
      kind: ProviderKind;
      baseUrl?: string;
      apiKey?: string;
      createOnly?: boolean;
      clearKey?: boolean;
      models: (ModelInput | ProviderModel)[];
      headers?: HeaderInput[];
      responsesApi?: boolean;
      allowedSpaces?: "all" | string[];
      spaceId?: string;
    },
    by: string,
  ): Promise<ProviderInfo> {
    const base = this.checkBase(input.baseUrl ?? this.defaultBase(input.kind), input.kind);
    const scope = this.scopeOf(input);
    const secretName = secretNameFor(input.name);
    const existing = this.store.findProvider(input.name, input.spaceId ?? null);
    if (existing && input.createOnly) {
      throw new ApiError("conflict", "This provider already exists. Refresh to see its current settings.");
    }
    let keyed: boolean;
    if (input.apiKey) {
      await this.secrets.set(secretName, scope, input.apiKey, by);
      keyed = true;
    } else if (input.clearKey) {
      await this.secrets.delete(secretName, scope);
      keyed = false;
    } else if (await this.secrets.has(secretName, scope)) {
      keyed = true;
    } else if (input.kind === "openai_compatible") {
      // A server on the admin's own network (vLLM, llama.cpp, Ollama) often takes no key at all.
      keyed = false;
    } else {
      throw new ApiError(
        "invalid_input",
        `${input.name} has no key yet. Send the provider's API key as apiKey.`,
      );
    }

    const headers: ProviderHeaderRow[] = [];
    const seen = new Set<string>();
    for (const h of input.headers ?? []) {
      const lower = h.name.toLowerCase();
      if (seen.has(lower)) throw new ApiError("invalid_input", `The header ${h.name} is there twice.`);
      seen.add(lower);
      if (h.secret) {
        const name = headerSecretName(input.name, h.name);
        if (h.value) await this.secrets.set(name, scope, h.value, by);
        else if (!(await this.secrets.has(name, scope))) {
          throw new ApiError("invalid_input", `The secret header ${h.name} needs a value.`);
        }
        headers.push({ name: h.name, secret: true });
      } else {
        headers.push({ name: h.name, secret: false, value: h.value ?? "" });
      }
    }
    // Secret headers that are gone, or no longer secret, take their saved values with them.
    for (const old of existing?.headers ?? []) {
      if (old.secret && !headers.some((h) => h.secret && h.name.toLowerCase() === old.name.toLowerCase())) {
        await this.secrets.delete(headerSecretName(input.name, old.name), scope);
      }
    }

    const models: ProviderModel[] = [];
    for (const m of input.models) {
      const model = providerModelOf(m);
      if (!models.some((x) => x.id === model.id)) models.push(model);
    }
    const allowed = input.spaceId ? "all" : (input.allowedSpaces ?? "all");
    const row = this.store.upsertProvider({
      name: input.name,
      label: input.label?.trim() || null,
      kind: input.kind,
      baseUrl: base,
      secretName,
      spaceId: input.spaceId ?? null,
      allowedSpaces: allowed === "all" ? "all" : [...new Set(allowed)],
      models,
      headers,
      responsesApi: input.responsesApi ?? false,
      keyed,
      by,
    });
    return this.info(row);
  }

  async remove(name: string, spaceId: string | undefined): Promise<void> {
    const row = this.store.findProvider(name, spaceId ?? null);
    if (!row) {
      throw new ApiError(
        "not_found",
        `There is no provider called ${name}${spaceId ? " in that space" : ""}. List providers to see what's set up.`,
      );
    }
    const scope = this.scopeOf(row);
    await this.secrets.delete(row.secretName, scope);
    for (const h of row.headers)
      if (h.secret) await this.secrets.delete(headerSecretName(row.name, h.name), scope);
    this.store.deleteProvider(row.id);
  }

  /**
   * Providers a space may use: its own, and the workspace's that are for every space or list this one, unless the
   * space has one of the same name. Without a space, every organization provider.
   */
  forSpace(spaceId: string | undefined): ProviderRow[] {
    const all = this.store.listProviders();
    const own = all.filter((p) => spaceId !== undefined && p.spaceId === spaceId);
    const names = new Set(own.map((p) => p.name));
    const shared = all.filter(
      (p) =>
        p.spaceId === null &&
        !names.has(p.name) &&
        (spaceId === undefined || p.allowedSpaces === "all" || p.allowedSpaces.includes(spaceId)),
    );
    return [...own, ...shared].filter((p) => this.offered(p.kind) && this.onlineAllowed(p.baseUrl));
  }

  /** Online providers aren't offered in air-gapped mode; an OpenAI-compatible address is the admin's own. */
  private offered(kind: ProviderKind): boolean {
    return kind === "openai_compatible" || this.defaultBase(kind) !== undefined;
  }

  /** A provider model's settings for a stable id the space may use, if there is one. */
  modelFor(stableId: string, spaceId: string | undefined): ProviderModel | undefined {
    const slash = stableId.indexOf("/");
    if (slash <= 0) return undefined;
    const provider = this.forSpace(spaceId).find((p) => p.name === stableId.slice(0, slash));
    return provider?.models.find((m) => m.id === stableId.slice(slash + 1));
  }

  private async headersOf(row: ProviderRow): Promise<{ headers: Record<string, string>; secrets: string[] }> {
    const scope = this.scopeOf(row);
    const headers: Record<string, string> = {};
    const secrets: string[] = [];
    for (const h of row.headers) {
      if (!h.secret) {
        if (h.value) headers[h.name] = h.value;
        continue;
      }
      const value = await this.secrets.get(headerSecretName(row.name, h.name), scope);
      if (value) {
        headers[h.name] = value;
        secrets.push(value);
      }
    }
    if (row.keyed) {
      const key = await this.secrets.get(row.secretName, scope);
      if (!key) {
        throw new ApiError(
          "unavailable",
          `The key for ${row.name} is missing. An organization admin needs to set it again in Settings, Models.`,
        );
      }
      headers.authorization = `Bearer ${key}`;
      secrets.push(key);
    }
    return { headers, secrets };
  }

  /** Where a request for `<provider>/<model>` goes, with the key attached. Broker-only. */
  async upstream(stableId: string, spaceId: string | undefined): Promise<Upstream> {
    const slash = stableId.indexOf("/");
    const providerName = slash > 0 ? stableId.slice(0, slash) : stableId;
    const model = slash > 0 ? stableId.slice(slash + 1) : "";
    const provider = this.forSpace(spaceId).find((p) => p.name === providerName);
    if (!provider || !model) {
      throw new ApiError(
        "not_found",
        `There is no model ${stableId} for this space: its provider may have been removed, or this space may no longer use it. Choose another model from the picker, or ask an organization admin to add the provider.`,
      );
    }
    const { headers, secrets } = await this.headersOf(provider);
    this.store.touchProvider(provider.id);
    return {
      provider,
      model,
      settings: provider.models.find((m) => m.id === model) ?? providerModelOf(model),
      baseUrl: provider.baseUrl,
      headers,
      secrets,
    };
  }

  // Discovery and the connection test

  private async target(input: z.input<typeof modelTools.providersDiscover.input>): Promise<Target> {
    const saved = input.name ? this.store.findProvider(input.name, input.spaceId ?? null) : undefined;
    if (!input.baseUrl && saved && !input.apiKey && !input.headers) {
      this.checkBase(saved.baseUrl, saved.kind);
      const { headers, secrets } = await this.headersOf(saved);
      return { baseUrl: saved.baseUrl, headers, secrets };
    }
    const kind = input.kind ?? "openai_compatible";
    const baseUrl = this.checkBase(input.baseUrl ?? saved?.baseUrl ?? this.defaultBase(kind), kind);
    const headers: Record<string, string> = {};
    const secrets: string[] = [];
    const scope = this.scopeOf(input);
    for (const h of input.headers ?? []) {
      let value = h.value;
      if (!value && h.secret && saved)
        value = await this.secrets.get(headerSecretName(saved.name, h.name), scope);
      if (!value) continue;
      headers[h.name] = value;
      if (h.secret) secrets.push(value);
    }
    const key = input.apiKey ?? (saved?.keyed ? await this.secrets.get(saved.secretName, scope) : undefined);
    if (key) {
      headers.authorization = `Bearer ${key}`;
      secrets.push(key);
    }
    return { baseUrl, headers, secrets };
  }

  private async call(
    t: Target,
    path: string,
    init: { method: "GET" } | { method: "POST"; body: unknown },
  ): Promise<{ status: number; json: unknown; text: string }> {
    let res: Response;
    try {
      res = await this.fetcher(`${t.baseUrl}${path}`, {
        method: init.method,
        headers: { ...t.headers, ...(init.method === "POST" ? { "content-type": "application/json" } : {}) },
        ...(init.method === "POST" ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const e = err as Error;
      const why =
        e.name === "TimeoutError" ? `no answer in ${Math.round(this.timeoutMs / 1000)} seconds` : e.message;
      throw new ApiError(
        "unavailable",
        redactSecrets(
          `Couldn't reach ${t.baseUrl}: ${why}. Check the address; a server on this computer is at http://localhost:<port>/v1 from TurnPanel's server.`,
          t.secrets,
        ),
      );
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text };
  }

  /** The provider's own words for a failed answer, with the status said plainly. */
  private failure(t: Target, status: number, json: unknown, text: string, model?: string): string {
    const said =
      (json as { error?: { message?: unknown } | string } | undefined)?.error ??
      (json as { detail?: unknown })?.detail;
    const message =
      typeof said === "string"
        ? said
        : typeof (said as { message?: unknown })?.message === "string"
          ? ((said as { message: string }).message as string)
          : text.slice(0, 300);
    const plain =
      status === 401 || status === 403
        ? `The provider refused the key (${status}). Check the API key and any required headers.`
        : status === 404
          ? model && /model/i.test(message)
            ? `The provider doesn't serve the model ${model} (404). Check its id against Discover models.`
            : "Nothing answered at that address (404). The base address usually ends in /v1."
          : status === 429
            ? "The provider is limiting requests (429). Try again in a moment, or check the account's limits."
            : `The provider answered ${status}.`;
    return redactSecrets(message ? `${plain} It said: ${message}` : plain, t.secrets);
  }

  async discover(input: z.input<typeof modelTools.providersDiscover.input>): Promise<ProviderModel[]> {
    const t = await this.target(input);
    const r = await this.call(t, "/models", { method: "GET" });
    if (r.status < 200 || r.status >= 300) {
      throw new ApiError("unavailable", this.failure(t, r.status, r.json, r.text));
    }
    const models = parseModelList(r.json);
    if (!models) {
      throw new ApiError(
        "unavailable",
        "The address answered, but not with a list of models. Check that it is the API's base address, ending in /v1.",
      );
    }
    return models;
  }

  async test(
    input: z.input<typeof modelTools.providersTest.input>,
  ): Promise<z.output<typeof modelTools.providersTest.output>> {
    const t = await this.target(input);
    const step = async (body: Record<string, unknown>, check: (json: unknown) => string | undefined) => {
      const started = this.clock().getTime();
      try {
        const r = await this.call(t, "/chat/completions", { method: "POST", body });
        const latencyMs = Math.max(0, this.clock().getTime() - started);
        if (r.status < 200 || r.status >= 300) {
          return { ok: false, latencyMs, error: this.failure(t, r.status, r.json, r.text, input.model) };
        }
        const problem = check(r.json);
        return problem ? { ok: false, latencyMs, error: problem } : { ok: true, latencyMs };
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.max(0, this.clock().getTime() - started),
          error: redactSecrets(ApiError.from(err).message, t.secrets),
        };
      }
    };
    const chat = await step(
      {
        model: input.model,
        messages: [{ role: "user", content: "Reply with the word OK." }],
        max_tokens: 16,
        stream: false,
      },
      (json) =>
        Array.isArray((json as { choices?: unknown })?.choices)
          ? undefined
          : "The answer wasn't a chat completion. Check that the address is an OpenAI-compatible API.",
    );
    if (!input.tools || !chat.ok) return { ok: chat.ok, chat };
    const tools = await step(
      {
        model: input.model,
        messages: [{ role: "user", content: "What time is it? Use the get_time tool." }],
        tools: [
          {
            type: "function",
            function: {
              name: "get_time",
              description: "Gives the current time.",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        max_tokens: 64,
        stream: false,
      },
      (json) => {
        const message = (json as { choices?: { message?: Record<string, unknown> }[] })?.choices?.[0]
          ?.message;
        const calls = message?.tool_calls ?? message?.function_call;
        return (Array.isArray(calls) ? calls.length > 0 : Boolean(calls))
          ? undefined
          : "The model answered without calling the tool. It may not support tool calls, or the server needs them turned on (for vLLM, --enable-auto-tool-choice with a --tool-call-parser).";
      },
    );
    return { ok: tools.ok, chat, tools };
  }
}

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0
    ? Math.round(v)
    : typeof v === "string" && /^\d+$/.test(v)
      ? Number(v)
      : undefined;

const perMillion = (v: unknown, perToken: boolean): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.round((perToken ? n * 1_000_000 : n) * 1e6) / 1e6;
};

/**
 * Reads a `GET /models` answer into models with what the provider reports: OpenAI's `{ data: [{ id }] }`, OpenRouter's
 * context, output limit, modalities, parameters and per-token prices, vLLM's `max_model_len`, llama.cpp's `meta`,
 * Together's bare list with per-million prices, and the like. Undefined when it isn't a list of models.
 */
export function parseModelList(json: unknown): ProviderModel[] | undefined {
  const list = Array.isArray(json)
    ? json
    : Array.isArray((json as { data?: unknown })?.data)
      ? (json as { data: unknown[] }).data
      : Array.isArray((json as { models?: unknown })?.models)
        ? (json as { models: unknown[] }).models
        : undefined;
  if (!list) return undefined;
  const out: ProviderModel[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const m = raw as Record<string, unknown>;
    const id = typeof m.id === "string" ? m.id : typeof m.name === "string" ? m.name : undefined;
    if (!id || out.some((x) => x.id === id)) continue;
    const top = (m.top_provider ?? {}) as Record<string, unknown>;
    const meta = (m.meta ?? {}) as Record<string, unknown>;
    const arch = (m.architecture ?? {}) as Record<string, unknown>;
    const caps = (m.capabilities ?? {}) as Record<string, unknown>;
    const params = Array.isArray(m.supported_parameters) ? (m.supported_parameters as unknown[]) : [];
    const modalities = [
      ...(Array.isArray(arch.input_modalities) ? (arch.input_modalities as unknown[]) : []),
      ...(Array.isArray(m.input_modalities) ? (m.input_modalities as unknown[]) : []),
      ...(Array.isArray(m.modalities) ? (m.modalities as unknown[]) : []),
    ];
    const contextLength =
      num(m.context_length) ??
      num(m.context_window) ??
      num(m.max_model_len) ??
      num(top.context_length) ??
      num(meta.n_ctx_train) ??
      num(m.max_context_length);
    const maxOutputTokens =
      num(top.max_completion_tokens) ?? num(m.max_completion_tokens) ?? num(m.max_output_tokens);
    const reasoning =
      params.includes("reasoning") ||
      params.includes("include_reasoning") ||
      params.includes("reasoning_effort") ||
      caps.reasoning === true ||
      caps.thinking === true;
    const tools =
      params.length > 0
        ? params.includes("tools")
        : caps.tools === true || caps.function_calling === true || caps.tools === undefined;
    const vision =
      modalities.includes("image") ||
      caps.vision === true ||
      (Array.isArray(m.capabilities) && m.capabilities.includes("vision"));
    // OpenRouter prices per token as strings; Together per million as numbers.
    const pricing = (m.pricing ?? {}) as Record<string, unknown>;
    const perToken = typeof pricing.prompt === "string" || typeof pricing.completion === "string";
    const input = perMillion(pricing.prompt ?? pricing.input, perToken);
    const output = perMillion(pricing.completion ?? pricing.output, perToken);
    const displayName = typeof m.name === "string" && m.name !== id ? m.name : undefined;
    out.push(
      modelTools.providerModel.parse({
        id,
        ...(displayName ? { name: displayName } : {}),
        ...(contextLength ? { contextLength } : {}),
        ...(maxOutputTokens ? { maxOutputTokens } : {}),
        tools,
        vision,
        reasoning,
        reasoningFormat: reasoning
          ? params.includes("reasoning")
            ? "reasoning"
            : "reasoning_effort"
          : "none",
        ...(input !== undefined && output !== undefined
          ? { price: { inputPerMillion: input, outputPerMillion: output } }
          : {}),
      }),
    );
  }
  return out;
}
