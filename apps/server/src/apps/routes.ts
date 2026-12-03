import { ApiError, appTools } from "@turnpanel/api";
import type { Hono } from "hono";
import { z } from "zod";
import type { Broker } from "../broker/broker.js";
import type { AppEnv } from "../http/app.js";
import type { AppBridge } from "./bridge.js";
import { appPageHeaders } from "./build.js";
import { appPageTag, servedAppPage } from "./host-scripts.js";
import { iconHeaders } from "./icon.js";
import type { AppService } from "./service.js";
import { STALE_PAGE_HTML, stalePageHeaders } from "./stale-page.js";

const appsList = appTools.appsList;

export interface AppRoutesDeps {
  apps: AppService;
  bridge: AppBridge;
  broker: Broker;
}

const callBody = z.object({ token: z.string().min(1), tool: z.string().min(1).max(100), args: z.unknown() });
const tokenBody = z.object({ token: z.string().min(1) });
const jobBody = z.object({
  token: z.string().min(1),
  jobId: z.string().min(1).max(64),
  // What the app asked for, so a refusal is logged as job.open or job.embed.
  purpose: z.enum(["open", "embed"]).optional(),
});

const logBody = z.object({
  token: z.string().min(1),
  view: z.string().max(64).nullable().default(null),
  entries: z
    .array(
      z.object({
        level: z.enum(["warn", "error"]),
        source: z.enum(["console", "error"]),
        message: z.string().max(2000),
      }),
    )
    .max(50),
});

async function json(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new ApiError("invalid_input", "The request body isn't valid JSON.");
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success)
    throw new ApiError(
      "invalid_input",
      `The request isn't valid: ${r.error.issues[0]?.message ?? "check the body"}.`,
    );
  return r.data;
}

/** Whether an If-None-Match header names the tag (a list, weak or strong, or `*`). */
function etagMatches(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  return header.split(",").some((t) => {
    const v = t.trim();
    return v === "*" || v === tag || v === `W/${tag}`;
  });
}

/**
 * The routes of apps, mounted on the HTTP app by the server (`createApp({ mount })`):
 * - `GET /app-content/<space>/<app>/<build>`: the built page, with its strict CSP. Same server, separate path:
 *   the page is sandboxed to an opaque origin by its CSP and by the iframe, so it has no access to anything here.
 * - `GET /app-icon/<space>/<app>`: the app's icon.svg, served as an image with a policy that runs nothing.
 * - `POST /api/v1/spaces/<space>/apps/<app>/session`: opens an app for the signed-in person.
 * - `POST /api/v1/app-bridge/call`, `/close`, `/link`, `/job`: what the UI relays from the app's page.
 */
export function mountAppRoutes(app: Hono<AppEnv>, deps: AppRoutesDeps): void {
  app.get("/app-content/:spaceId/:appId/:buildId", (c) => {
    const principal = c.get("principal");
    if (!principal) throw new ApiError("unauthenticated", "Sign in to open apps.");
    const { spaceId, appId, buildId } = c.req.param();
    const decision = deps.broker.decide(principal, appsList, spaceId, {});
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
    const page = deps.apps.builtPage(spaceId, appId);
    if (!page || page.buildId !== buildId) {
      // A stale link after an update: a page (never the error's JSON) that tells the frame's host, which opens the
      // app again for a fresh session and the new build id (stale-page.ts).
      return new Response(STALE_PAGE_HTML, { status: 404, headers: stalePageHeaders() });
    }
    // The page at a build's address changes only with the host's own scripts, so its tag is both. A page the
    // browser already has is a 304 and isn't sent again (it is about 350 kB, which a slow link feels each open).
    const etag = appPageTag(page.buildId);
    const headers: Record<string, string> = { ...appPageHeaders(page), etag };
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      delete headers["content-type"];
      return new Response(null, { status: 304, headers });
    }
    return new Response(servedAppPage(page.html), { status: 200, headers });
  });

  // The app's icon.svg, for <img> only: served as an image under a policy that loads and runs nothing.
  app.get("/app-icon/:spaceId/:appId", (c) => {
    const principal = c.get("principal");
    if (!principal) throw new ApiError("unauthenticated", "Sign in to see apps.");
    const { spaceId, appId } = c.req.param();
    const decision = deps.broker.decide(principal, appsList, spaceId, {});
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
    const svg = deps.apps.iconSvg(spaceId, appId);
    if (svg === null) throw new ApiError("not_found", "That app has no icon.");
    return new Response(svg, { status: 200, headers: iconHeaders() });
  });

  app.post("/api/v1/spaces/:spaceId/apps/:appId/session", async (c) => {
    const principal = c.get("principal");
    if (!principal) throw new ApiError("unauthenticated", "Sign in to open apps.");
    return c.json(await deps.bridge.openCurrent(principal, c.req.param("spaceId"), c.req.param("appId")));
  });

  app.post("/api/v1/app-bridge/call", async (c) => {
    const body = parse(callBody, await json(c.req.raw));
    const result = await deps.bridge.call(
      c.get("principal"),
      body.token,
      body.tool,
      body.args,
      c.get("requestId"),
    );
    return c.json(result ?? null);
  });

  app.post("/api/v1/app-bridge/log", async (c) => {
    const body = parse(logBody, await json(c.req.raw));
    deps.bridge.log(c.get("principal"), body.token, body.view, body.entries);
    return c.json({ ok: true });
  });

  app.post("/api/v1/app-bridge/close", async (c) => {
    deps.bridge.close(parse(tokenBody, await json(c.req.raw)).token);
    return c.json({ ok: true });
  });

  // Whether the app may send the person to one of its jobs or show its chat, and its state (job.check, job.open, job.embed).
  app.post("/api/v1/app-bridge/job", async (c) => {
    const body = parse(jobBody, await json(c.req.raw));
    return c.json(deps.bridge.jobLink(c.get("principal") ?? null, body.token, body.jobId, body.purpose));
  });
}
