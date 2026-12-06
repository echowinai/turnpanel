import { ApiError, type Principal } from "@turnpanel/api";
import type { Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import { type GatewayCaller, type ModelGateway, parseBody } from "./gateway.js";
import type { ModelsService } from "./service.js";

export interface ModelEndpointDeps {
  gateway: ModelGateway;
  service: ModelsService;
  backgroundCaller?(authorization: string): (GatewayCaller & { model: string }) | undefined;
  /** Where the routes are mounted. Harnesses reach them as `http://models.turnpanel.internal/v1` (vm-networking.md §2). */
  basePath?: string;
}

/** OpenAI clients read `{ error: { message, type, code } }`, not TurnPanel's own error body. */
function errorResponse(err: unknown): Response {
  const e = ApiError.from(err);
  return new Response(JSON.stringify({ error: { message: e.message, type: e.code, code: e.code } }), {
    status: e.status,
    headers: { "content-type": "application/json" },
  });
}

/** The space a job or run token belongs to. These tokens always name exactly one. */
function callerOf(principal: Principal | null): GatewayCaller {
  if (!principal) {
    throw new ApiError(
      "unauthenticated",
      "Send the job or run token as a Bearer token. Harnesses get it in TURNPANEL_TOKEN.",
    );
  }
  if (principal.caller !== "job" && principal.caller !== "run") {
    throw new ApiError(
      "forbidden",
      "The model endpoint is for jobs and programs in a space. Use a job or run token.",
    );
  }
  const spaceId =
    Array.isArray(principal.spaces) && principal.spaces.length === 1 ? principal.spaces[0] : undefined;
  if (!spaceId)
    throw new ApiError("forbidden", "This token isn't tied to one space, so it can't use models.");
  return { spaceId, personId: principal.personId, jobId: principal.jobId, runId: principal.runId };
}

/**
 * Mounts the cluster model endpoint (models.md §4): `/v1/chat/completions`, `/v1/embeddings`, `/v1/models`, and
 * `/v1/responses` for providers that serve it,
 * authenticated by the job or run token the app's middleware already resolved. It is plumbing for harnesses and
 * programs inside spaces, not a public API gateway.
 */
export function mountModelEndpoint(app: Hono<AppEnv>, deps: ModelEndpointDeps): void {
  const base = (deps.basePath ?? "/v1").replace(/\/+$/, "");

  app.get(`${base}/models`, async (c) => {
    try {
      const caller = callerOf(c.get("principal"));
      const { items } = await deps.service.list({ spaceId: caller.spaceId, includeEmbedding: true });
      return c.json({
        object: "list",
        data: items.map((m) => ({
          id: m.id,
          object: "model",
          created: 0,
          owned_by: m.nodeName ?? m.provider ?? "turnpanel",
          // TurnPanel's own fields: where it runs, whether it is ready, and what it can do.
          turnpanel: {
            kind: m.kind,
            node: m.nodeName,
            state: m.state,
            context_length: m.contextLength,
            max_output_tokens: m.maxOutputTokens,
            capabilities: m.capabilities,
          },
        })),
      });
    } catch (err) {
      return errorResponse(err);
    }
  });

  for (const path of ["/v1/chat/completions", "/v1/embeddings", "/v1/responses"] as const) {
    app.post(`${base}${path.slice("/v1".length)}`, async (c) => {
      try {
        const background = deps.backgroundCaller?.(c.req.header("authorization") ?? "");
        const caller = background ?? callerOf(c.get("principal"));
        const text = await c.req.text();
        const body = parseBody(text);
        if (background && (path !== "/v1/chat/completions" || body.model !== background.model))
          throw new ApiError(
            "forbidden",
            "This background credential is limited to its selected chat model.",
          );
        const res = await deps.gateway.forward(path, text, caller, c.req.raw.signal);
        const headers = new Headers();
        for (const name of ["content-type", "cache-control"]) {
          const v = res.headers.get(name);
          if (v) headers.set(name, v);
        }
        return new Response(res.body, { status: res.status, headers });
      } catch (err) {
        return errorResponse(err);
      }
    });
  }
}
