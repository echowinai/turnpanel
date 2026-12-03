import { modelTools, newId } from "@turnpanel/api";
import { z } from "zod";
import { type Database, readJson, writeJson } from "../storage/database.js";
import type { ModelDetails, ModelRow } from "./types.js";

const capabilitiesJson = z.object({
  vision: z.boolean().default(false),
  tools: z.boolean().default(false),
  reasoning: z.boolean().default(false),
  embedding: z.boolean().optional(),
});

const detailsJson = z.object({
  files: z.array(z.string()).default([]),
  mmproj: z.string().optional(),
  sha256: z.record(z.string(), z.string()).optional(),
  quantisation: z.string().optional(),
  architecture: z.string().optional(),
  kvBytesPerToken: z.number().optional(),
  repo: z.string().optional(),
});

interface RawModel {
  id: string;
  node_id: string;
  name: string;
  source: string;
  bytes: number | null;
  context_length: number | null;
  capabilities: string;
  state: ModelRow["state"];
  keep_loaded: number;
  added_by: string | null;
  added_at: string;
  details: string;
}

function toModel(r: RawModel): ModelRow {
  return {
    id: r.id,
    nodeId: r.node_id,
    name: r.name,
    source: r.source,
    bytes: r.bytes ?? 0,
    contextLength: r.context_length ?? 0,
    capabilities: readJson(capabilitiesJson, r.capabilities, "models.capabilities"),
    state: r.state,
    keepLoaded: r.keep_loaded === 1,
    addedBy: r.added_by,
    addedAt: r.added_at,
    details: readJson(detailsJson, r.details, "models.details") as ModelDetails,
  };
}

export type ProviderKind = "openai_compatible" | "anthropic" | "openrouter" | "google";
export type ProviderModel = modelTools.ProviderModel;

/** A header sent to the provider. A secret one's value is in the secret stores under `secretName`. */
export interface ProviderHeaderRow {
  name: string;
  secret: boolean;
  value?: string;
}

export interface ProviderRow {
  id: string;
  name: string;
  label: string | null;
  kind: ProviderKind;
  baseUrl: string;
  secretName: string;
  spaceId: string | null;
  /** For an organization provider, the spaces that may use it. */
  allowedSpaces: "all" | string[];
  models: ProviderModel[];
  headers: ProviderHeaderRow[];
  responsesApi: boolean;
  /** Whether it was saved with a key; one without (a local server) sends none. */
  keyed: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

interface RawProvider {
  id: string;
  name: string;
  label: string | null;
  kind: ProviderKind;
  base_url: string;
  secret_name: string;
  space_id: string | null;
  allowed_spaces: string;
  models: string;
  headers: string;
  responses_api: number;
  keyed: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
}

const providerModels = z.array(modelTools.providerModel);
const providerHeaders = z.array(
  z.object({ name: z.string(), secret: z.boolean(), value: z.string().optional() }),
);
const allowedSpaces = z.union([z.literal("all"), z.array(z.string())]);

function toProvider(r: RawProvider): ProviderRow {
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    kind: r.kind,
    baseUrl: r.base_url,
    secretName: r.secret_name,
    spaceId: r.space_id,
    allowedSpaces: readJson(allowedSpaces, r.allowed_spaces, "model_providers.allowed_spaces"),
    models: readJson(providerModels, r.models, "model_providers.models"),
    headers: readJson(providerHeaders, r.headers, "model_providers.headers"),
    responsesApi: r.responses_api === 1,
    keyed: r.keyed === 1,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastUsedAt: r.last_used_at,
  };
}

export interface ProviderUsageRow {
  spaceId: string;
  model: string;
  provider: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  estimatedRequests: number;
}

export const benchmarkResult = z.object({
  measuredAt: z.string(),
  memoryBandwidthGBps: z.number().optional(),
  /** Generation and prompt speed per model name. */
  models: z.record(
    z.string(),
    z.object({ generationTokensPerSecond: z.number(), promptTokensPerSecond: z.number().optional() }),
  ),
});
export type BenchmarkResult = z.infer<typeof benchmarkResult>;

/** The models, providers and benchmark rows of the cluster directory (data-schemas.md section 2). */
export class ModelStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  // Models

  listModels(): ModelRow[] {
    return this.db.all<RawModel>("select * from models order by name, node_id").map(toModel);
  }

  getModel(id: string): ModelRow | undefined {
    const r = this.db.get<RawModel>("select * from models where id = ?", [id]);
    return r ? toModel(r) : undefined;
  }

  findModel(nodeId: string, name: string): ModelRow | undefined {
    const r = this.db.get<RawModel>("select * from models where node_id = ? and name = ?", [nodeId, name]);
    return r ? toModel(r) : undefined;
  }

  insertModel(input: {
    nodeId: string;
    name: string;
    source: string;
    bytes: number;
    contextLength: number;
    capabilities: ModelRow["capabilities"];
    state: ModelRow["state"];
    keepLoaded: boolean;
    addedBy: string | null;
    details: ModelDetails;
  }): ModelRow {
    const id = newId("model");
    this.db.run(
      "insert into models (id, node_id, name, source, bytes, context_length, capabilities, state, keep_loaded, added_by, added_at, details) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        input.nodeId,
        input.name,
        input.source,
        input.bytes,
        input.contextLength,
        writeJson(capabilitiesJson, input.capabilities, "models.capabilities"),
        input.state,
        input.keepLoaded ? 1 : 0,
        input.addedBy,
        this.clock().toISOString(),
        writeJson(detailsJson, input.details, "models.details"),
      ],
    );
    return this.getModel(id) as ModelRow;
  }

  updateModel(
    id: string,
    patch: Partial<
      Pick<
        ModelRow,
        "state" | "bytes" | "contextLength" | "keepLoaded" | "nodeId" | "capabilities" | "details"
      >
    >,
  ): void {
    const sets: string[] = [];
    const params: (string | number)[] = [];
    const set = (column: string, value: string | number) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.state !== undefined) set("state", patch.state);
    if (patch.bytes !== undefined) set("bytes", patch.bytes);
    if (patch.contextLength !== undefined) set("context_length", patch.contextLength);
    if (patch.keepLoaded !== undefined) set("keep_loaded", patch.keepLoaded ? 1 : 0);
    if (patch.nodeId !== undefined) set("node_id", patch.nodeId);
    if (patch.capabilities !== undefined) {
      sets.push("capabilities = ?");
      params.push(writeJson(capabilitiesJson, patch.capabilities, "models.capabilities"));
    }
    if (patch.details !== undefined) {
      sets.push("details = ?");
      params.push(writeJson(detailsJson, patch.details, "models.details"));
    }
    if (sets.length === 0) return;
    this.db.run(`update models set ${sets.join(", ")} where id = ?`, [...params, id]);
  }

  deleteModel(id: string): void {
    this.db.run("delete from models where id = ?", [id]);
  }

  // Providers

  listProviders(): ProviderRow[] {
    return this.db.all<RawProvider>("select * from model_providers order by name").map(toProvider);
  }

  findProvider(name: string, spaceId: string | null): ProviderRow | undefined {
    const r = this.db.get<RawProvider>(
      "select * from model_providers where name = ? and coalesce(space_id, '') = ?",
      [name, spaceId ?? ""],
    );
    return r ? toProvider(r) : undefined;
  }

  upsertProvider(input: {
    name: string;
    label: string | null;
    kind: ProviderKind;
    baseUrl: string;
    secretName: string;
    spaceId: string | null;
    allowedSpaces: "all" | string[];
    models: ProviderModel[];
    headers: ProviderHeaderRow[];
    responsesApi: boolean;
    keyed: boolean;
    by: string | null;
  }): ProviderRow {
    const now = this.clock().toISOString();
    const existing = this.findProvider(input.name, input.spaceId);
    const values = [
      input.label,
      input.kind,
      input.baseUrl,
      input.secretName,
      writeJson(allowedSpaces, input.allowedSpaces, "model_providers.allowed_spaces"),
      writeJson(providerModels, input.models, "model_providers.models"),
      writeJson(providerHeaders, input.headers, "model_providers.headers"),
      input.responsesApi ? 1 : 0,
      input.keyed ? 1 : 0,
    ];
    if (existing) {
      this.db.run(
        "update model_providers set label = ?, kind = ?, base_url = ?, secret_name = ?, allowed_spaces = ?, models = ?, headers = ?, responses_api = ?, keyed = ?, updated_at = ? where id = ?",
        [...values, now, existing.id],
      );
      return this.findProvider(input.name, input.spaceId) as ProviderRow;
    }
    this.db.run(
      "insert into model_providers (label, kind, base_url, secret_name, allowed_spaces, models, headers, responses_api, keyed, id, name, space_id, created_by, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [...values, newId("provider"), input.name, input.spaceId, input.by, now, now],
    );
    return this.findProvider(input.name, input.spaceId) as ProviderRow;
  }

  deleteProvider(id: string): void {
    this.db.run("delete from model_providers where id = ?", [id]);
  }

  touchProvider(id: string): void {
    this.db.run("update model_providers set last_used_at = ? where id = ?", [this.clock().toISOString(), id]);
  }

  // Usage on providers' models

  addProviderUsage(e: {
    spaceId: string;
    model: string;
    provider: string;
    promptTokens: number;
    completionTokens: number;
    estimated: boolean;
  }): void {
    const day = this.clock().toISOString().slice(0, 10);
    this.db.run(
      `insert into provider_usage (space_id, model, provider, day, requests, prompt_tokens, completion_tokens, estimated_requests)
       values (?, ?, ?, ?, 1, ?, ?, ?)
       on conflict (space_id, model, day) do update set
         requests = requests + 1,
         prompt_tokens = prompt_tokens + excluded.prompt_tokens,
         completion_tokens = completion_tokens + excluded.completion_tokens,
         estimated_requests = estimated_requests + excluded.estimated_requests`,
      [e.spaceId, e.model, e.provider, day, e.promptTokens, e.completionTokens, e.estimated ? 1 : 0],
    );
  }

  /** Totals since a day (`YYYY-MM-DD`), per space and model; one space's when given. */
  providerUsage(since: string, spaceId?: string): ProviderUsageRow[] {
    return this.db
      .all<{
        space_id: string;
        model: string;
        provider: string;
        requests: number;
        prompt_tokens: number;
        completion_tokens: number;
        estimated_requests: number;
      }>(
        `select space_id, model, max(provider) as provider, sum(requests) as requests, sum(prompt_tokens) as prompt_tokens,
           sum(completion_tokens) as completion_tokens, sum(estimated_requests) as estimated_requests
         from provider_usage where day >= ? and (? is null or space_id = ?)
         group by space_id, model order by model, space_id`,
        [since, spaceId ?? null, spaceId ?? null],
      )
      .map((r) => ({
        spaceId: r.space_id,
        model: r.model,
        provider: r.provider,
        requests: r.requests,
        promptTokens: r.prompt_tokens,
        completionTokens: r.completion_tokens,
        estimatedRequests: r.estimated_requests,
      }));
  }

  // Benchmarks

  getBenchmark(nodeId: string): BenchmarkResult | undefined {
    const r = this.db.get<{ result: string }>("select result from node_benchmarks where node_id = ?", [
      nodeId,
    ]);
    return r ? readJson(benchmarkResult, r.result, "node_benchmarks.result") : undefined;
  }

  setBenchmark(nodeId: string, result: BenchmarkResult): void {
    this.db.run(
      "insert into node_benchmarks (node_id, result, measured_at) values (?, ?, ?) on conflict (node_id) do update set result = excluded.result, measured_at = excluded.measured_at",
      [nodeId, writeJson(benchmarkResult, result, "node_benchmarks.result"), result.measuredAt],
    );
  }
}
