import { ApiError, withoutReasoning } from "@turnpanel/api";
import type { ModelGateway } from "./gateway.js";
import type { ModelsService } from "./service.js";

/**
 * The interfaces the memory curator and recall use. The memory module (apps/server/src/memory/embedder.ts)
 * defines the same shapes; they are kept structurally identical so either can be passed where the other is asked.
 */
export const EMBEDDING_DIMENSION = 384;

export interface BackgroundUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface BackgroundModel {
  /** One turn on the space's background model; returns the reply text. */
  complete(prompt: string, onUsage?: (usage: BackgroundUsage) => void): Promise<string>;
}

export interface Embedder {
  /** Names the model and version. A different id means stored vectors are stale. */
  readonly id: string;
  readonly dimension: typeof EMBEDDING_DIMENSION;
  /** One unit-length vector per text, in order. */
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

/** Reasoning models put their thinking in the reply; the curator wants the answer. */
export function stripThinking(text: string): string {
  return withoutReasoning(text).trim();
}

export interface GatewayBackgroundOptions {
  gateway: ModelGateway;
  service: ModelsService;
  spaceId: string;
  /** The space's background model setting (data-schemas.md section 3); read on every call so a change applies at once. */
  model(): string | undefined;
  maxTokens?: number;
}

/** The background model of one space, run through the same routing as every other request. */
export class GatewayBackgroundModel implements BackgroundModel {
  constructor(private readonly o: GatewayBackgroundOptions) {}

  async complete(prompt: string, onUsage?: (usage: BackgroundUsage) => void): Promise<string> {
    const model = this.o.model();
    if (!model) {
      throw new ApiError(
        "unavailable",
        "This space has no background model. Choose one in the space's Settings, Models, or turn memory curation off.",
      );
    }
    const res = await this.o.gateway.forward(
      "/v1/chat/completions",
      JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: this.o.maxTokens ?? 2048,
        temperature: 0.2,
        stream: false,
      }),
      { spaceId: this.o.spaceId },
    );
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError("unavailable", `The background model (${model}) failed: ${text.slice(0, 300)}`);
    }
    const result = JSON.parse(text) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const content = result.choices?.[0]?.message?.content;
    if (result.usage) {
      const { prompt_tokens, completion_tokens } = result.usage;
      onUsage?.({
        ...(typeof prompt_tokens === "number" && Number.isFinite(prompt_tokens) && prompt_tokens >= 0
          ? { inputTokens: Math.ceil(prompt_tokens) }
          : {}),
        ...(typeof completion_tokens === "number" &&
        Number.isFinite(completion_tokens) &&
        completion_tokens >= 0
          ? { outputTokens: Math.ceil(completion_tokens) }
          : {}),
      });
    }
    if (typeof content !== "string") {
      throw new ApiError("unavailable", `The background model (${model}) sent no reply.`);
    }
    return stripThinking(content);
  }
}

export interface LocalEmbedderOptions {
  gateway: ModelGateway;
  service: ModelsService;
  /** Texts per request. */
  batch?: number;
}

function normalise(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return v.map((x) => x / norm);
}

/** The memory embedding model of this node (models.md §2): always loaded, 384 dimensions. */
export class LocalEmbedder implements Embedder {
  readonly dimension = EMBEDDING_DIMENSION;

  constructor(private readonly o: LocalEmbedderOptions) {}

  /** Changes when the embedding model does, so memory knows to re-embed. */
  get id(): string {
    const row = this.o.service.embeddingModel();
    return row ? `llama.cpp:${row.name}` : "llama.cpp:none";
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    const row = this.o.service.embeddingModel();
    if (!row) {
      throw new ApiError(
        "unavailable",
        "This node has no memory embedding model. Import one in Settings, Models (a 384-dimension GGUF such as all-MiniLM-L6-v2) and mark it as the embedding model.",
      );
    }
    const out: Float32Array[] = [];
    const size = this.o.batch ?? 32;
    for (let i = 0; i < texts.length; i += size) {
      const res = await this.o.gateway.forward(
        "/v1/embeddings",
        JSON.stringify({ model: `local/${row.name}`, input: texts.slice(i, i + size) }),
        { spaceId: undefined },
      );
      const body = await res.text();
      if (!res.ok) throw new ApiError("unavailable", `The embedding model failed: ${body.slice(0, 300)}`);
      const data = (JSON.parse(body) as { data?: { index?: number; embedding: number[] }[] }).data ?? [];
      const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      if (sorted.length !== Math.min(size, texts.length - i)) {
        throw new ApiError("unavailable", "The embedding model returned the wrong number of vectors.");
      }
      for (const d of sorted) {
        if (d.embedding.length !== EMBEDDING_DIMENSION) {
          throw new ApiError(
            "invalid_input",
            `${row.name} makes ${d.embedding.length}-dimension vectors; memory needs ${EMBEDDING_DIMENSION}. Use a 384-dimension embedding model.`,
          );
        }
        out.push(normalise(Float32Array.from(d.embedding)));
      }
    }
    return out;
  }
}
