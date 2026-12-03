import { ApiError, newId, type Principal } from "@turnpanel/api";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { z } from "zod";
import { serveRawFile } from "../files/raw-route.js";
import type { DynamicTool, ToolRegistry } from "../registry/registry.js";
import type { Listener } from "./origin.js";
import { requestOrigin } from "./origin.js";

/** Turns a request's credential into a principal (api.md §3). Null means no valid credential. */
export interface Authenticator {
  authenticate(
    headers: Headers,
    origin: Pick<Principal, "origin" | "ip" | "userAgent">,
  ): Promise<Principal | null>;
}

export interface HttpBindings {
  listener: Listener;
  remoteAddress: string | undefined;
}

export type AppEnv = {
  Bindings: HttpBindings;
  Variables: {
    principal: Principal | null;
    requestId: string;
    origin: Pick<Principal, "origin" | "ip" | "userAgent">;
  };
};

export interface AppDeps {
  registry: ToolRegistry;
  auth: Authenticator;
  trustedProxies: () => readonly string[];
  /** Extra routes owned by other features (sign-in, MCP, hooks), mounted before the tool routes. */
  mount?: (app: Hono<AppEnv>) => void;
  /**
   * Where an unexpected error goes before the caller gets the plain "Something went wrong" message. Without it the
   * cause is lost, and the Health page's "report a problem" has nothing to report.
   */
  logUnexpected?: (where: string, error: unknown) => void;
}

function errorResponse(err: ApiError): Response {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const retry = err.details?.retryAfter;
  // Rate limits, and a connection that is down and reconnecting, say when to come back.
  if ((err.status === 429 || err.status === 503) && typeof retry === "number")
    headers["retry-after"] = String(retry);
  return new Response(JSON.stringify(err.toJSON()), { status: err.status, headers });
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    const apiErr = ApiError.from(err);
    // A tool's own error was logged by the registry already (it keeps the cause on the ApiError it throws).
    if (!(err instanceof ApiError)) deps.logUnexpected?.(`${c.req.method} ${c.req.path}`, err);
    return errorResponse(apiErr);
  });
  app.notFound((c) =>
    c.req.path.startsWith("/api/")
      ? errorResponse(new ApiError("not_found", `There is no API route ${c.req.method} ${c.req.path}.`))
      : c.text("Not found", 404),
  );

  app.use("*", async (c, next) => {
    const { origin, ip } = requestOrigin(
      c.env.listener,
      c.env.remoteAddress,
      c.req.raw.headers,
      deps.trustedProxies(),
    );
    const userAgent = c.req.header("user-agent");
    const o = { origin, ip, userAgent };
    c.set("origin", o);
    c.set("requestId", newId("request"));
    c.set("principal", await deps.auth.authenticate(c.req.raw.headers, o));
    await next();
  });

  deps.mount?.(app);

  app.get("/api/v1/health", (c) => c.json({ ok: true }));

  const requirePrincipal = (p: Principal | null): Principal => {
    if (!p) throw new ApiError("unauthenticated", "Sign in, or send an API key as a Bearer token.");
    return p;
  };

  // A space's own tools (its integrations', its apps') are listed for the space asked about or the one a job's or
  // run's credential implies, so programs in a space see what its agents see (integrations.md §4).
  const listTools = (principal: Principal, space: string | undefined) => ({
    items: deps.registry.visibleTo(principal, space ?? deps.registry.impliedSpace(principal)).map((t) => ({
      name: t.name,
      description: t.description,
      scope: t.scope,
      access: t.access,
      inputSchema:
        (t as DynamicTool).inputJsonSchema ??
        z.toJSONSchema(t.input, { io: "input", unrepresentable: "any" }),
    })),
  });

  app.get("/api/v1/tools", (c) =>
    c.json(listTools(requirePrincipal(c.get("principal")), c.req.query("space"))),
  );

  app.get("/api/v1/spaces/:spaceId/tools", (c) =>
    c.json(listTools(requirePrincipal(c.get("principal")), c.req.param("spaceId"))),
  );

  const callTool = async (
    principal: Principal,
    name: string,
    space: string | undefined,
    body: unknown,
    requestId: string,
  ) => deps.registry.call({ principal, tool: name, space, input: body, requestId });

  const readBody = async (req: Request): Promise<unknown> => {
    const text = await req.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new ApiError("invalid_input", "The request body isn't valid JSON.");
    }
  };

  // Direct clients benefit from compression. The proxy owns encoding on its listener: compressing here
  // too can leave a compressed payload inside the proxy's encoding, which browsers cannot read as JSON.
  const compressDirect = compress({ threshold: 2048 });
  const compressed: typeof compressDirect = (c, next) =>
    c.env.listener === "proxy" ? next() : compressDirect(c, next);
  app.use("/api/v1/tools/*", compressed);
  app.use("/api/v1/spaces/:spaceId/tools/*", compressed);

  app.post("/api/v1/tools/:name", async (c) => {
    const principal = requirePrincipal(c.get("principal"));
    const result = await callTool(
      principal,
      c.req.param("name"),
      c.req.query("space"),
      await readBody(c.req.raw),
      c.get("requestId"),
    );
    return c.json(result ?? null);
  });

  app.post("/api/v1/spaces/:spaceId/tools/:name", async (c) => {
    const principal = requirePrincipal(c.get("principal"));
    const result = await callTool(
      principal,
      c.req.param("name"),
      c.req.param("spaceId"),
      await readBody(c.req.raw),
      c.get("requestId"),
    );
    return c.json(result ?? null);
  });

  app.get("/api/v1/spaces/:spaceId/files/raw", async (c) => {
    const principal = requirePrincipal(c.get("principal"));
    const spaceId = c.req.param("spaceId");
    return serveRawFile({
      path: c.req.query("path"),
      download: c.req.query("download") === "1",
      range: c.req.header("range"),
      read: async (path, offset, length) =>
        (await callTool(
          principal,
          "files.read",
          spaceId,
          { path, offset, length },
          c.get("requestId"),
        )) as Awaited<ReturnType<Parameters<typeof serveRawFile>[0]["read"]>>,
    });
  });

  return app;
}
