import { ApiError } from "@turnpanel/api";
import {
  estimatePrompt,
  fitChatRequest,
  fixChatStream,
  fixCompletion,
  streamFromCompletion,
  type Usage,
  usageOf as usageOfJson,
} from "./compat.js";
import type { HostedModels } from "./hosted.js";
import type { ModelManager } from "./manager.js";
import { type ProviderService, redactSecrets } from "./providers.js";
import type { ClusterModels, ModelsService } from "./service.js";
import type { LoadProgress, LocalEngine } from "./types.js";

export type GatewayPath = "/v1/chat/completions" | "/v1/embeddings" | "/v1/responses";

export interface GatewayCaller {
  spaceId: string | undefined;
  personId?: string;
  jobId?: string;
  runId?: string;
}

export type { Usage } from "./compat.js";

export interface GatewayDeps {
  service: ModelsService;
  manager: ModelManager;
  engine: LocalEngine;
  providers: ProviderService;
  hosted: HostedModels;
  nodeName: string;
  cluster?: ClusterModels;
  /** Tells the job how a model is loading, as `model.loading` job events (job-events.md). */
  onLoading?(
    caller: GatewayCaller,
    e: { model: string; node: string; progress?: number; queuePosition?: number },
  ): void;
  /** Called after a hosted model answered, with what it reported using (audit `hosted_model.used`). */
  onHostedUsage?(caller: GatewayCaller, e: { model: string; usage: Usage | undefined }): void;
  /**
   * Called after a provider's model answered, with the usage it reported, or an estimate from the text when it
   * reported none (`estimated`), for the usage views and the job's `usage` event.
   */
  onProviderUsage?(
    caller: GatewayCaller,
    e: { model: string; provider: string; usage: Usage; estimated: boolean },
  ): void;
  fetch?: typeof fetch;
}

/** Calls an OpenAI-style body and returns the model id it names, or throws a plain error. */
export function parseBody(text: string): { body: Record<string, unknown>; model: string } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError("invalid_input", "The request body isn't valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError("invalid_input", "The request body must be a JSON object.");
  }
  const model = (body as Record<string, unknown>).model;
  if (typeof model !== "string" || model.length === 0) {
    throw new ApiError(
      "invalid_input",
      'The request needs a "model", such as local/<name>. GET /v1/models lists them.',
    );
  }
  return { body: body as Record<string, unknown>, model };
}

/** Wraps a response so `done` runs when its body ends, errors or is cancelled by the caller. */
export function afterBody(res: Response, done: () => void): Response {
  if (!res.body) {
    done();
    return res;
  }
  const reader = res.body.getReader();
  let finished = false;
  const finish = () => {
    if (!finished) {
      finished = true;
      done();
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done: end, value } = await reader.read();
        if (end) {
          finish();
          controller.close();
        } else controller.enqueue(value);
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

/** Reads the `usage` a chat completion reports, from a JSON answer or the last chunks of an event stream. */
export function usageOf(text: string): Usage | undefined {
  try {
    return usageOfJson(JSON.parse(text));
  } catch {
    // Not one JSON document: an event stream. The usage is in a late data line.
  }
  const lines = text.split("\n").filter((l) => l.startsWith("data:"));
  for (let i = lines.length - 1; i >= 0; i--) {
    const payload = (lines[i] as string).slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const u = usageOfJson(JSON.parse(payload));
      if (u) return u;
    } catch {
      // A partial line; keep looking.
    }
  }
  return undefined;
}

/**
 * Sends a chat or embeddings request to wherever its model runs: a local engine (loading it first), another
 * node, a provider with its key, or TurnPanel-hosted models through the add-on. The cluster model endpoint, the background
 * model and the embedder all go through here, so there is one place that decides.
 */
export class ModelGateway {
  private readonly fetcher: typeof fetch;

  constructor(private readonly d: GatewayDeps) {
    this.fetcher = d.fetch ?? fetch;
  }

  async forward(
    path: GatewayPath,
    rawBody: string,
    caller: GatewayCaller,
    signal?: AbortSignal,
  ): Promise<Response> {
    const { body, model } = parseBody(rawBody);
    const route = this.d.service.resolve(model, caller.spaceId);
    if (path === "/v1/responses" && route.kind !== "provider") {
      throw new ApiError(
        "invalid_input",
        "Only a provider's models with the Responses API turned on answer /v1/responses. Use /v1/chat/completions.",
      );
    }
    switch (route.kind) {
      case "local": {
        if (path !== "/v1/embeddings" || !route.row.capabilities.embedding) {
          throw new ApiError(
            "forbidden",
            "Bundled inference is reserved for memory embeddings. Connect a provider for chat.",
          );
        }
        const release = await this.d.manager.acquire(route.row, {
          spaceId: caller.spaceId ?? "system",
          onProgress: (p) => this.reportLoading(caller, route.row.name, p),
        });
        try {
          const res = await this.d.engine.request(
            path as "/v1/chat/completions" | "/v1/embeddings",
            JSON.stringify({ ...body, model: route.row.name }),
            signal,
          );
          return afterBody(res, release);
        } catch (err) {
          release();
          throw err;
        }
      }
      case "remote": {
        if (!this.d.cluster) {
          throw new ApiError(
            "unavailable",
            `${route.row.name} runs on another node and the node link isn't connected.`,
          );
        }
        return this.d.cluster.forward(route.nodeId, {
          path: path as "/v1/chat/completions" | "/v1/embeddings",
          body: JSON.stringify({ ...body, model: route.row.name }),
          modelName: route.row.name,
          spaceId: caller.spaceId ?? "system",
        });
      }
      case "provider":
        return this.forwardToProvider(path, body, route.stableId, caller, signal);
      case "hosted": {
        const may = await this.d.hosted.mayUse(caller.spaceId);
        if (!may.ok) throw new ApiError("forbidden", may.message);
        const streaming = body.stream === true;
        const sent = {
          ...body,
          model: route.hostedId,
          // Streamed answers only carry usage when asked, and the audit record needs it.
          ...(streaming && path === "/v1/chat/completions"
            ? { stream_options: { include_usage: true } }
            : {}),
        };
        // The add-on forwards to TurnPanel's hosted-models service and passes streams through (addon.md §5).
        const res = await this.d.hosted.forward(
          path as "/v1/chat/completions" | "/v1/embeddings",
          sent,
          signal,
        );
        return this.recordHostedUsage(res, caller, route.stableId);
      }
    }
  }

  /**
   * A provider's model: the request fitted to the model's settings, the answer put back into OpenAI's shape
   * (models.md §1.1), errors with any secret hidden, and the usage reported or estimated.
   */
  private async forwardToProvider(
    path: GatewayPath,
    body: Record<string, unknown>,
    stableId: string,
    caller: GatewayCaller,
    signal?: AbortSignal,
  ): Promise<Response> {
    const up = await this.d.providers.upstream(stableId, caller.spaceId);
    const report = (usage: Usage, estimated: boolean) =>
      this.d.onProviderUsage?.(caller, { model: stableId, provider: up.provider.name, usage, estimated });
    const failed = async (res: Response) =>
      new Response(redactSecrets(await res.text(), up.secrets), {
        status: res.status,
        headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
      });

    if (path === "/v1/embeddings") {
      const res = await this.send(
        `${up.baseUrl}/embeddings`,
        { ...body, model: up.model },
        up.headers,
        signal,
      );
      return res.ok ? res : failed(res);
    }
    if (path === "/v1/responses") {
      if (!up.provider.responsesApi) {
        throw new ApiError(
          "invalid_input",
          `${up.provider.name} isn't set up for the Responses API. Use /v1/chat/completions, or turn the Responses API on for it in Settings, Models.`,
        );
      }
      const res = await this.send(
        `${up.baseUrl}/responses`,
        { ...body, model: up.model },
        up.headers,
        signal,
      );
      if (!res.ok) return failed(res);
      const prompt = estimatePrompt({ messages: [{ content: JSON.stringify(body.input ?? "") }] });
      // Without reported usage, about a quarter of a streamed answer's characters are its text.
      return this.watchUsage(res, (usage, chars) =>
        report(usage ?? { promptTokens: prompt, completionTokens: Math.ceil(chars / 16) }, !usage),
      );
    }

    let sent = fitChatRequest({ ...body, model: up.model }, up.settings);
    const prompt = estimatePrompt(sent);
    let res = await this.send(`${up.baseUrl}/chat/completions`, sent, up.headers, signal);
    if ((res.status === 400 || res.status === 422) && sent.stream_options) {
      // Some servers refuse `stream_options`; ask again without it and estimate the usage.
      const text = await res.clone().text();
      if (/stream_options/i.test(text)) {
        const { stream_options: _, ...rest } = sent;
        sent = rest;
        res = await this.send(`${up.baseUrl}/chat/completions`, sent, up.headers, signal);
      }
    }
    if (!res.ok) return failed(res);

    const wantsStream = body.stream === true;
    const streamed = (res.headers.get("content-type") ?? "").includes("event-stream");
    if (streamed && res.body) {
      return new Response(fixChatStream(res.body, up.settings, prompt, report), {
        status: res.status,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      report({ promptTokens: prompt, completionTokens: Math.ceil(text.length / 4) }, true);
      return new Response(text, { status: res.status, headers: { "content-type": "text/plain" } });
    }
    const fixed = fixCompletion(json, up.settings, prompt);
    report(fixed.usage, fixed.estimated);
    if (wantsStream) {
      return new Response(streamFromCompletion(fixed.json), {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    return new Response(JSON.stringify(fixed.json), {
      status: res.status,
      headers: { "content-type": "application/json" },
    });
  }

  private async send(
    url: string,
    body: unknown,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<Response> {
    try {
      return await this.fetcher(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ApiError(
        "unavailable",
        `Couldn't reach the model provider: ${(err as Error).message}. Check the connection and the provider's address.`,
      );
    }
  }

  private reportLoading(caller: GatewayCaller, name: string, p: LoadProgress): void {
    if (p.state === "loaded") return;
    this.d.onLoading?.(caller, {
      model: `local/${name}`,
      node: this.d.nodeName,
      ...(p.state === "queued" && p.position !== undefined ? { queuePosition: p.position } : {}),
      ...(p.state === "loading" ? { progress: 0 } : {}),
    });
  }

  /** Passes the answer through and reports its usage once the body has been read to the end. */
  private recordHostedUsage(res: Response, caller: GatewayCaller, model: string): Response {
    return this.watchUsage(res, (usage) =>
      this.d.onHostedUsage?.(caller, { model, usage: res.ok ? usage : undefined }),
    );
  }

  /** Passes an answer through and calls `done` with its usage and how many characters it had, once read. */
  private watchUsage(res: Response, done: (usage: Usage | undefined, chars: number) => void): Response {
    if (!res.body) {
      done(undefined, 0);
      return res;
    }
    // Event streams carry usage in their last events, so a short tail will do; a JSON answer needs all of it.
    const keep = (res.headers.get("content-type") ?? "").includes("event-stream")
      ? 16 * 1024
      : 4 * 1024 * 1024;
    let tail = "";
    let seenAll = 0;
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    const seen = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const { done: end, value } = await reader.read();
        if (end) {
          done(usageOf(tail), seenAll);
          controller.close();
          return;
        }
        const piece = decoder.decode(value, { stream: true });
        seenAll += piece.length;
        tail = (tail + piece).slice(-keep);
        controller.enqueue(value);
      },
      cancel: (reason) => {
        done(usageOf(tail), seenAll);
        return reader.cancel(reason);
      },
    });
    return new Response(seen, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
}
