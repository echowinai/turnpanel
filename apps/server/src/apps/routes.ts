import { ApiError, appTools, type Principal } from "@turnpanel/api";
import type { Hono } from "hono";
import { z } from "zod";
import type { Broker } from "../broker/broker.js";
import type { NodeLinks } from "../cluster/links.js";
import type { AppEnv } from "../http/app.js";
import type { AppBridge } from "./bridge.js";
import { appPageHeaders } from "./build.js";
import { appPageTag, servedAppPage } from "./host-scripts.js";
import { iconHeaders } from "./icon.js";
import type { AppService } from "./service.js";
import { appSpaceHint } from "./sessions.js";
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

export interface AppRouteCluster {
  selfId: string;
  home(spaceId: string): string | undefined;
  links: Pick<NodeLinks, "handle" | "request">;
}

type Caller = { principal: Principal | null; requestId: string };
const address = z.object({ spaceId: z.string().min(1), appId: appTools.APP_ID });
const tokenSpace = ({ token }: { token: string }) => appSpaceHint(token);

// These endpoints are outside the tool registry. Forward only the named operation and its
// validated arguments, never HTTP credentials, an arbitrary URL, or a caller-selected node.
function operation<T extends object, R>(
  cluster: AppRouteCluster | undefined,
  method: string,
  schema: z.ZodType<T>,
  space: (input: T) => string | undefined,
  local: (caller: Caller, input: T) => R,
) {
  cluster?.links.handle(method, async (value) => {
    const request = value as Caller & { input: unknown };
    if (request?.principal?.caller !== "session" || !request.principal.personId)
      throw new ApiError("forbidden", "An app requires a signed-in person.");
    const input = parse(schema, request.input);
    const id = space(input);
    if (!id || cluster.home(id) !== cluster.selfId)
      throw new ApiError("unavailable", "This space has moved. Reopen the app.");
    // Keep structured bridge refusal details through the link's code/message-only error transport.
    try {
      return { result: await local(request, input) };
    } catch (error) {
      return { error: ApiError.from(error).toJSON() };
    }
  });
  return async (caller: Caller, input: T): Promise<Awaited<R>> => {
    const id = space(input);
    const node = id && cluster?.home(id);
    if (!cluster || !node || node === cluster.selfId) return await local(caller, input);
    if (!caller.principal && !("token" in input))
      throw new ApiError("unauthenticated", "Sign in to open apps.");
    if (caller.principal?.caller !== "session" || !caller.principal.personId)
      throw new ApiError("forbidden", "An app requires a signed-in person.");
    const reply = (await cluster.links.request(
      node,
      method,
      { principal: caller.principal, requestId: caller.requestId, input },
      120_000,
    )) as { result: Awaited<R> } | { error: ReturnType<ApiError["toJSON"]> };
    if ("error" in reply) throw new ApiError(reply.error.code, reply.error.message, reply.error.details);
    return reply.result;
  };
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
export function mountAppRoutes(app: Hono<AppEnv>, deps: AppRoutesDeps, cluster?: AppRouteCluster): void {
  const read = (principal: Principal | null, spaceId: string) => {
    if (!principal) throw new ApiError("unauthenticated", "Sign in to open apps.");
    const decision = deps.broker.decide(principal, appsList, spaceId, {});
    if (!decision.allowed) throw new ApiError(decision.code, decision.message);
  };
  const pageFor = operation(
    cluster,
    "app.page",
    address,
    (p) => p.spaceId,
    ({ principal }, { spaceId, appId }) => {
      read(principal, spaceId);
      const page = deps.apps.builtPage(spaceId, appId);
      if (!page) return null;
      const { html, buildId, scriptHash, styleHash } = page;
      return { html, buildId, scriptHash, styleHash };
    },
  );
  const icon = operation(
    cluster,
    "app.icon",
    address,
    (p) => p.spaceId,
    ({ principal }, { spaceId, appId }) => {
      read(principal, spaceId);
      return deps.apps.iconSvg(spaceId, appId);
    },
  );
  const open = operation(
    cluster,
    "app.open",
    address,
    (p) => p.spaceId,
    ({ principal }, { spaceId, appId }) => {
      if (!principal) throw new ApiError("unauthenticated", "Sign in to open apps.");
      return deps.bridge.openCurrent(principal, spaceId, appId);
    },
  );
  const call = operation(cluster, "app.call", callBody, tokenSpace, ({ principal, requestId }, body) =>
    deps.bridge.call(principal, body.token, body.tool, body.args, requestId),
  );
  const log = operation(cluster, "app.log", logBody, tokenSpace, ({ principal }, body) =>
    deps.bridge.log(principal, body.token, body.view, body.entries),
  );
  const close = operation(cluster, "app.close", tokenBody, tokenSpace, ({ principal }, body) =>
    deps.bridge.close(body.token, principal),
  );
  const job = operation(cluster, "app.job", jobBody, tokenSpace, ({ principal }, body) =>
    deps.bridge.jobLink(principal, body.token, body.jobId, body.purpose),
  );

  app.get("/app-content/:spaceId/:appId/:buildId", async (c) => {
    const { buildId } = c.req.param();
    const page = await pageFor(c.var, parse(address, c.req.param()));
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
  app.get("/app-icon/:spaceId/:appId", async (c) => {
    const svg = await icon(c.var, parse(address, c.req.param()));
    if (svg === null) throw new ApiError("not_found", "That app has no icon.");
    return new Response(svg, { status: 200, headers: iconHeaders() });
  });

  app.post("/api/v1/spaces/:spaceId/apps/:appId/session", async (c) => {
    return c.json(await open(c.var, parse(address, c.req.param())));
  });

  app.post("/api/v1/app-bridge/call", async (c) => {
    const result = await call(c.var, parse(callBody, await json(c.req.raw)));
    return c.json(result ?? null);
  });
  app.post("/api/v1/app-bridge/log", async (c) => {
    await log(c.var, parse(logBody, await json(c.req.raw)));
    return c.json({ ok: true });
  });
  app.post("/api/v1/app-bridge/close", async (c) => {
    await close(c.var, parse(tokenBody, await json(c.req.raw)));
    return c.json({ ok: true });
  });
  app.post("/api/v1/app-bridge/job", async (c) => {
    return c.json(await job(c.var, parse(jobBody, await json(c.req.raw))));
  });
}
