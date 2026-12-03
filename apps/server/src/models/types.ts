import type { modelTools } from "@turnpanel/api";

type ModelCapabilities = modelTools.ModelCapabilities;

/** What the model manager asks of an engine, so MLX can sit beside llama.cpp later (models.md §2). */

export interface EngineModelSpec {
  /** The name the engine knows the model by; also its file or folder name in the models folder. */
  name: string;
  contextLength: number;
  /** An embedding model answers `/v1/embeddings` and no chat. */
  embedding: boolean;
}

export type EngineLoadState = "unloaded" | "loading" | "loaded" | "failed";

export interface EngineModelStatus {
  name: string;
  state: EngineLoadState;
  /** Why a load failed, in the engine's words. */
  error?: string;
}

export interface LocalEngine {
  /** `llama.cpp`, later `mlx`. */
  readonly id: string;
  /** Whether the engine process is up and answering. */
  readonly ready: boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Tells the engine which models exist (after a download, import or removal). Loaded models stay loaded. */
  configure(models: readonly EngineModelSpec[]): Promise<void>;
  status(): Promise<EngineModelStatus[]>;
  /** Starts loading and returns when the engine has accepted the request, not when the model is ready. */
  load(name: string): Promise<void>;
  unload(name: string): Promise<void>;
  /** Sends an OpenAI-style request to the engine and returns its raw response (streams pass through). */
  request(
    path: "/v1/chat/completions" | "/v1/embeddings",
    body: string,
    signal?: AbortSignal,
  ): Promise<Response>;
  /** Called when the engine process dies unexpectedly; every model it held is gone. */
  onExit(listener: (reason: string) => void): () => void;
}

export interface ModelDetails {
  /** File names under the model's folder, in shard order. */
  files: string[];
  mmproj?: string;
  sha256?: Record<string, string>;
  quantisation?: string;
  architecture?: string;
  /** Bytes the key-value cache costs for each token of context, from the file's own metadata. */
  kvBytesPerToken?: number;
  repo?: string;
}

export interface ModelRow {
  id: string;
  nodeId: string;
  name: string;
  source: string;
  bytes: number;
  contextLength: number;
  capabilities: ModelCapabilities & { embedding?: boolean };
  state: "downloading" | "ready" | "failed";
  keepLoaded: boolean;
  addedBy: string | null;
  addedAt: string;
  details: ModelDetails;
}

/** The node's memory as the planner sees it (space-runtime.md §4). */
export interface MemoryBudget {
  physicalBytes(): number;
  /** Memory the space VMs on this node reserve. */
  vmReservedBytes(): number;
}

export type RunState = "unloaded" | "queued" | "loading" | "loaded" | "failed";

export interface LoadProgress {
  state: "queued" | "loading" | "loaded";
  /** 1 is first in line; only while queued. */
  position?: number;
}

/** Published on the `models` stream topic (api.md §4). */
export type ModelsEvent =
  | {
      type: "model.state";
      nodeId: string;
      modelId: string;
      name: string;
      state: RunState;
      position?: number;
      error?: string;
    }
  | {
      type: "download.progress";
      nodeId: string;
      modelId: string;
      name: string;
      receivedBytes: number;
      totalBytes: number;
      state: "downloading" | "verifying" | "ready" | "failed" | "cancelled";
      error?: string;
    }
  | { type: "model.changed"; modelId: string };
