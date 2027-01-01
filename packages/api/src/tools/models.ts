import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** What a model can do, as far as the model file and the provider say (models.md §8). */
export const modelCapabilities = z.object({
  vision: z.boolean().default(false),
  tools: z.boolean().default(false),
  reasoning: z.boolean().default(false),
});
export type ModelCapabilities = z.infer<typeof modelCapabilities>;

export const modelKind = z.enum(["local", "provider", "hosted"]);

/** Live state of a model in the picker: where it is and whether it can answer now. */
export const modelState = z.enum([
  "loaded",
  "loading",
  "queued",
  "on_disk",
  "downloading",
  "download_failed",
  "node_offline",
  "available",
  "unavailable",
]);

/** Whether a local model fits its node, so the picker can say so before anyone chooses it. */
export const modelFit = z.object({
  verdict: z.enum(["fits", "tight", "too_big"]),
  needBytes: z.number(),
  availableBytes: z.number(),
  message: z.string(),
});

export const modelEntry = z.object({
  /** Stable id: `local/<name>`, `hosted/<id>` or `<provider>/<model>`. */
  id: z.string(),
  name: z.string(),
  kind: modelKind,
  /** For provider models, the provider's name. */
  provider: z.string().optional(),
  nodeId: z.string().optional(),
  nodeName: z.string().optional(),
  /** Other nodes that hold the same model. */
  alsoOn: z.array(z.string()).default([]),
  state: modelState,
  /** 0 to 1 while downloading or loading. */
  progress: z.number().min(0).max(1).optional(),
  /** Why it can't be used now, in plain words. */
  reason: z.string().optional(),
  bytes: z.number().optional(),
  contextLength: z.number().optional(),
  quantisation: z.string().optional(),
  capabilities: modelCapabilities,
  keepLoaded: z.boolean().optional(),
  fit: modelFit.optional(),
  /** Measured generation speed on its node, when a benchmark has run. */
  tokensPerSecond: z.number().optional(),
  /** The `mdl_` row of a local model on its primary node. */
  rowId: z.string().optional(),
  /** For provider models: what the picker groups it under. */
  providerLabel: z.string().optional(),
  maxOutputTokens: z.number().optional(),
  /** US dollars per million tokens, when the admin set or the provider reported a price. */
  price: z.object({ inputPerMillion: z.number(), outputPerMillion: z.number() }).optional(),
});
export type ModelEntry = z.infer<typeof modelEntry>;

export const modelsList = defineTool({
  name: "models.list",
  description:
    "List the models you can choose: local ones with their node, live state and whether they fit, online providers' models, and TurnPanel-hosted ones where allowed. Pass spaceId to see what that space may use.",
  input: z.object({
    spaceId: z.string().optional(),
    kind: modelKind.optional(),
    /** Keep only models with every one of these capabilities. */
    capabilities: z.array(z.enum(["vision", "tools", "reasoning"])).default([]),
    minContext: z.number().int().positive().optional(),
    /** Hide local models that don't fit their node. */
    fitsOnly: z.boolean().default(false),
  }),
  output: z.object({ items: z.array(modelEntry), hostedModels: hostedStatus() }),
  access: "read",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
});

function hostedStatus() {
  return z.object({
    available: z.boolean(),
    /** `pro_required`, `not_configured`, `limit_reached`, `air_gap`, `not_connected` or `addon_missing`. */
    reason: z.string().optional(),
  });
}

export const catalogueEntry = z.object({
  repo: z.string(),
  downloads: z.number().optional(),
  likes: z.number().optional(),
  updatedAt: z.string().optional(),
  tags: z.array(z.string()).default([]),
});

/** One downloadable model in a repository: a file, or the shards of a split model, and a vision projector if any. */
export const catalogueFile = z.object({
  /** The name the model will have, from the file. */
  name: z.string(),
  files: z.array(z.string()).min(1),
  mmproj: z.string().optional(),
  bytes: z.number(),
  quantisation: z.string().optional(),
  /** Whether the repository gives a checksum for every file, so the download will be verified. */
  verifiable: z.boolean(),
  fit: modelFit.optional(),
});

export const providerKind = z.enum(["openai_compatible", "anthropic", "openrouter", "google"]);

/**
 * How a model takes and shows reasoning (models.md §1.1): `reasoning_effort` as OpenAI's field, `reasoning` as
 * OpenRouter's `{ reasoning: { effort } }`, `think_tags` when it writes `<think>...</think>` into its answer, or
 * `none` when it has no control for it.
 */
export const reasoningFormat = z.enum(["none", "reasoning_effort", "reasoning", "think_tags"]);

/** US dollars per million tokens, for usage estimates. */
export const modelPrice = z.object({
  inputPerMillion: z.number().min(0).max(100_000),
  outputPerMillion: z.number().min(0).max(100_000),
});
export type ModelPrice = z.infer<typeof modelPrice>;

/** One model a provider offers in the picker, with what it can do (models.md §1.1). */
export const providerModel = z.object({
  /** The id the provider knows it by. */
  id: z.string().min(1).max(200),
  /** What the picker calls it; the id when absent. */
  name: z.string().max(200).optional(),
  contextLength: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  tools: z.boolean().default(true),
  vision: z.boolean().default(false),
  reasoning: z.boolean().default(false),
  reasoningFormat: reasoningFormat.default("none"),
  /** Off for a server that can't stream: TurnPanel asks for the whole answer and streams it on. */
  streaming: z.boolean().default(true),
  /** Off for a model with no `system` role: system messages are put ahead of the first user message. */
  systemRole: z.boolean().default(true),
  price: modelPrice.optional(),
});
export type ProviderModel = z.infer<typeof providerModel>;

/** A request header sent to the provider. A secret one is kept with the secrets and never shown again. */
export const providerHeaderInput = z.object({
  name: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,64}$/, "A header name has letters, digits and - only.")
    .refine((n) => !["authorization", "content-type", "content-length", "host"].includes(n.toLowerCase()), {
      message: "TurnPanel sets that header itself. Put the key in the key field.",
    }),
  /** Omit to keep a secret header's saved value. */
  value: z.string().max(4096).optional(),
  secret: z.boolean().default(false),
});

export const providerHeader = z.object({
  name: z.string(),
  secret: z.boolean(),
  /** Only for headers that aren't secret. */
  value: z.string().optional(),
  hasValue: z.boolean(),
});

/** Everything about a provider except its key, which is never returned. */
export const providerInfo = z.object({
  id: z.string(),
  name: z.string(),
  /** What the picker groups its models under, such as "Office vLLM"; the name when absent. */
  label: z.string().optional(),
  kind: providerKind,
  baseUrl: z.string(),
  /** `null` for a provider the whole workspace may use, else the one space it belongs to. */
  spaceId: z.string().nullable(),
  /** For an organization provider: the spaces that may use it, or "all". */
  allowedSpaces: z.union([z.literal("all"), z.array(z.string())]),
  /** The models offered in the picker. */
  models: z.array(providerModel),
  headers: z.array(providerHeader),
  /** Whether it also serves `/v1/responses`, which the model endpoint then passes through. */
  responsesApi: z.boolean(),
  hasKey: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type ProviderInfo = z.infer<typeof providerInfo>;

export const providersList = defineTool({
  name: "providers.list",
  annotations: { readOnlyHint: true },
  description: "List the model providers with keys: name, kind, models and scope. Keys are never shown.",
  input: z.object({}),
  output: z.object({
    items: z.array(providerInfo),
    presets: z
      .array(
        z.object({
          name: z.string(),
          label: z.string(),
          baseUrl: z.string().url(),
          kind: providerKind,
          model: providerModel,
          keyUrl: z.string().url().optional(),
        }),
      )
      .optional(),
  }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

const providerName = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/, "Use lowercase letters, digits, - and _, starting with a letter.");

export const providersSet = defineTool({
  name: "providers.set",
  description:
    "Add or replace a model provider and its key (any OpenAI-compatible endpoint, Anthropic, OpenRouter, Google). The key and secret headers are write-only. Without a spaceId the whole organization may use it, or the spaces in allowedSpaces.",
  input: z.object({
    name: providerName,
    label: z.string().max(80).optional(),
    kind: providerKind,
    /** Required for openai_compatible; the others have defaults. */
    baseUrl: z.string().url().optional(),
    /** Refuse to update an existing entry when connecting from a preset. */
    createOnly: z.boolean().optional(),
    /** Omit to keep the existing key. An OpenAI-compatible endpoint may have none. */
    apiKey: z.string().min(1).max(8192).optional(),
    /** Forget the saved key (for an endpoint that needs none). */
    clearKey: z.boolean().default(false),
    /** A model id alone takes the defaults. */
    models: z
      .array(z.union([z.string().min(1).max(200), providerModel]))
      .max(500)
      .default([]),
    headers: z.array(providerHeaderInput).max(20).default([]),
    responsesApi: z.boolean().default(false),
    allowedSpaces: z.union([z.literal("all"), z.array(z.string())]).default("all"),
    spaceId: z.string().optional(),
  }),
  output: providerInfo,
  access: "workspace_admin",
  director: "never",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name", "kind", "baseUrl", "spaceId"],
});

export const providersRemove = defineTool({
  name: "providers.remove",
  description: "Remove a model provider and delete its key.",
  input: z.object({ name: z.string(), spaceId: z.string().optional() }),
  output: z.object({ ok: z.literal(true) }),
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name", "spaceId"],
});

/**
 * The endpoint a discovery or test is about: a saved provider by name, or a draft from the editor. A draft
 * without a key uses the saved provider's key when it names one, so an admin needn't type it again.
 */
const providerTarget = z.object({
  name: providerName.optional(),
  spaceId: z.string().optional(),
  kind: providerKind.default("openai_compatible"),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  headers: z.array(providerHeaderInput).max(20).optional(),
});

export const providersDiscover = defineTool({
  name: "providers.discover",
  description:
    "Ask a provider which models it serves (GET /models), with the context size, output limit, capabilities and price it reports.",
  input: providerTarget,
  output: z.object({ models: z.array(providerModel) }),
  access: "workspace_admin",
  director: (input) => (input.apiKey !== undefined || (input.headers?.length ?? 0) > 0 ? "never" : "allow"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name", "baseUrl", "spaceId"],
});

const testStep = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  /** Plain words on what went wrong: the wrong address, a refused key, an unknown model, no tool support. */
  error: z.string().optional(),
});

export const providersTest = defineTool({
  name: "providers.test",
  description:
    "Test a provider: a tiny chat completion on one of its models, and a tool call when the model is marked as using tools. Says how long each took and what went wrong.",
  input: providerTarget.extend({
    model: z.string().min(1).max(200),
    tools: z.boolean().default(false),
  }),
  output: z.object({ ok: z.boolean(), chat: testStep, tools: testStep.optional() }),
  access: "workspace_admin",
  director: (input) => (input.apiKey !== undefined || (input.headers?.length ?? 0) > 0 ? "never" : "allow"),
  exposure: exposedTo("session"),
  scope: "workspace",
  auditInput: ["name", "baseUrl", "spaceId", "model"],
});

export const providersUsage = defineTool({
  name: "providers.usage",
  description:
    "Tokens used on providers' models over the last days, per model and space, with the estimated cost where a price is set. Separate from harness subscription accounts.",
  input: z.object({
    days: z.number().int().min(1).max(366).default(30),
    spaceId: z.string().optional(),
  }),
  output: z.object({
    since: z.string(),
    items: z.array(
      z.object({
        model: z.string(),
        provider: z.string(),
        spaceId: z.string(),
        requests: z.number(),
        promptTokens: z.number(),
        completionTokens: z.number(),
        /** Requests whose provider reported no usage, so the tokens were estimated from the text. */
        estimatedRequests: z.number(),
        costUsd: z.number().optional(),
      }),
    ),
  }),
  access: "read",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const resourcesGet = defineTool({
  name: "resources.get",
  description:
    "Host and space resource use: each node's CPU, GPU and memory, what spaces reserve and use, what loaded models hold, and measured model speed.",
  input: z.object({}),
  output: z.object({
    nodes: z.array(
      z.object({
        nodeId: z.string(),
        name: z.string(),
        online: z.boolean(),
        cpu: z.object({ model: z.string(), cores: z.number(), loadPercent: z.number().optional() }),
        gpu: z.array(z.object({ name: z.string(), memoryBytes: z.number().optional() })),
        memory: z.object({
          totalBytes: z.number(),
          freeBytes: z.number(),
          hostReserveBytes: z.number(),
          vmReservedBytes: z.number(),
          modelsLoadedBytes: z.number(),
          /** True when the shared budget is nearly used up (screens.md §7). */
          tight: z.boolean(),
        }),
        spaces: z.array(
          z.object({
            spaceId: z.string(),
            reservedMemoryMiB: z.number(),
            usedMemoryMiB: z.number().optional(),
            cpuPercent: z.number().optional(),
            diskUsedGiB: z.number().optional(),
          }),
        ),
        loadedModels: z.array(
          z.object({
            id: z.string(),
            bytes: z.number(),
            keepLoaded: z.boolean(),
            lastUsedAt: z.string().nullable(),
          }),
        ),
        benchmark: z
          .object({
            measuredAt: z.string(),
            memoryBandwidthGBps: z.number().optional(),
            models: z.record(
              z.string(),
              z.object({
                generationTokensPerSecond: z.number(),
                promptTokensPerSecond: z.number().optional(),
              }),
            ),
          })
          .optional(),
      }),
    ),
  }),
  access: "read",
  exposure: exposedTo("session", "key"),
  scope: "workspace",
});
