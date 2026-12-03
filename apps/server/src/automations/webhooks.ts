import { ApiError, type AuditRecordInput } from "@turnpanel/api";
import type { Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import type { AutomationService } from "./service.js";

export interface WebhookDeps {
  /** The automations of a space this node hosts, or undefined for any other space. */
  automations(spaceId: string): AutomationService | undefined;
  audit: { record(input: AuditRecordInput): unknown };
  /** The largest body accepted (automations.md §7). Default 1 MiB. */
  maxBodyBytes?: number;
  /** Calls allowed per automation per minute, secret right or wrong. Default 60. */
  callsPerMinute?: number;
  now?: () => number;
}

const DEFAULT_MAX_BODY = 1024 * 1024;
const DEFAULT_RATE = 60;
const WINDOW_MS = 60_000;

/** The same answer for a wrong URL and a wrong secret, so a guesser learns nothing. */
const NOT_AUTHORISED =
  "That webhook address or secret isn't right. Check the URL and the secret you were shown when it was made.";

/**
 * `POST /hooks/<spaceId>/<automationId>` (automations.md §3, reaching.md §6). The secret is the
 * credential: a bearer token, or an HMAC of the body. The body goes to the run as a file and never
 * into the audit log.
 */
export function mountWebhooks(app: Hono<AppEnv>, deps: WebhookDeps): void {
  const maxBody = deps.maxBodyBytes ?? DEFAULT_MAX_BODY;
  const rate = deps.callsPerMinute ?? DEFAULT_RATE;
  const now = deps.now ?? Date.now;
  const calls = new Map<string, number[]>();

  const limited = (key: string): number | undefined => {
    const t = now();
    const recent = (calls.get(key) ?? []).filter((x) => t - x < WINDOW_MS);
    if (recent.length >= rate) {
      calls.set(key, recent);
      return Math.max(1, Math.ceil(((recent[0] as number) + WINDOW_MS - t) / 1000));
    }
    recent.push(t);
    calls.set(key, recent);
    return undefined;
  };

  app.post("/hooks/:spaceId/:automationId", async (c) => {
    const spaceId = c.req.param("spaceId");
    const automationId = c.req.param("automationId");
    const ip = c.get("origin")?.ip;
    const record = (
      outcome: "success" | "failure" | "denied",
      reason: string | undefined,
      details: Record<string, unknown>,
    ) =>
      deps.audit.record({
        actor: { type: "system", id: "webhook", ...(ip ? { ip } : {}) },
        action: "webhook.called",
        outcome,
        ...(reason ? { reason } : {}),
        target: { type: "automation", id: automationId, space: spaceId },
        context: { space: spaceId, automation: automationId },
        details,
      });
    const fail = (err: ApiError, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(err.toJSON()), {
        status: err.status,
        headers: { "content-type": "application/json", ...headers },
      });

    const service = deps.automations(spaceId);
    if (!service?.store.get(automationId) || !service.isWebhookAutomation(automationId)) {
      record("denied", "unknown_webhook", {});
      return fail(new ApiError("unauthenticated", NOT_AUTHORISED));
    }

    const retryAfter = limited(`${spaceId}/${automationId}`);
    if (retryAfter !== undefined) {
      record("denied", "rate_limited", {});
      return fail(
        new ApiError(
          "rate_limited",
          `This webhook was called too often. Try again in ${retryAfter} seconds.`,
          { retryAfter },
        ),
        { "retry-after": String(retryAfter) },
      );
    }

    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > maxBody) {
      record("denied", "too_large", { bytes: declared });
      return fail(
        new ApiError("quota_exceeded", `The request is larger than the ${maxBody} byte limit for webhooks.`),
      );
    }
    const body = await readLimited(c.req.raw, maxBody);
    if (!body) {
      record("denied", "too_large", {});
      return fail(
        new ApiError("quota_exceeded", `The request is larger than the ${maxBody} byte limit for webhooks.`),
      );
    }

    if (!service.verifyWebhook(automationId, c.req.raw.headers, body)) {
      record("denied", "bad_secret", { bytes: body.length });
      return fail(new ApiError("unauthenticated", NOT_AUTHORISED));
    }

    const contentType = c.req.header("content-type")?.split(";")[0]?.trim() || "application/octet-stream";
    const result = await service.receiveWebhook(automationId, {
      body,
      contentType,
      headers: c.req.raw.headers,
      actor: { type: "system", id: "webhook", ...(ip ? { ip } : {}) },
    });
    if (result.duplicate) {
      // Already accepted: the sender's retry gets a success, so it stops, and nothing runs twice.
      record("success", "duplicate", { bytes: body.length, contentType, run: result.runId });
      return c.json({ runId: result.runId, status: "duplicate" }, 200);
    }
    record(
      result.status === "skipped" ? "failure" : "success",
      result.status === "skipped" ? "not_run" : undefined,
      {
        bytes: body.length,
        contentType,
        run: result.runId,
        status: result.status,
      },
    );
    if (result.status === "skipped") {
      return fail(
        new ApiError(
          "conflict",
          `The webhook was received but the automation didn't run: ${result.reason ?? "it can't run right now"}`,
        ),
      );
    }
    return c.json({ runId: result.runId, status: result.status }, 202);
  });
}

/** The body, or null when it is over the limit. Stops reading as soon as the limit is passed. */
async function readLimited(req: Request, max: number): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
