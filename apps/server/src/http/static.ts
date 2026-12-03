import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Hono, MiddlewareHandler } from "hono";
import { compress } from "hono/compress";
import type { AppEnv } from "./app.js";

/** Hashed Vite assets never change under the same URL, so browsers can cache them for a year. */
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

/** Serves the built web UI, with index.html for client-side routes (api.md §1: the UI is a client of the API). */
export function mountUi(app: Hono<AppEnv>, uiDir: string | undefined): void {
  if (!uiDir || !existsSync(join(uiDir, "index.html"))) {
    app.get("/", (c) =>
      c.text("TurnPanel is running. The web UI isn't built: run `pnpm --filter @turnpanel/ui build`.", 200),
    );
    return;
  }
  // Read again whenever the file changes: a rebuild replaces the hashed asset names, and a copy kept from start
  // would point at files that are gone, which is a blank page.
  const indexFile = join(uiDir, "index.html");
  let index = { mtimeMs: -1, html: "" };
  const currentIndex = (): string => {
    const mtimeMs = statSync(indexFile, { throwIfNoEntry: false })?.mtimeMs ?? index.mtimeMs;
    if (mtimeMs !== index.mtimeMs) index = { mtimeMs, html: readFileSync(indexFile, "utf8") };
    return index.html;
  };
  // Compress text assets for direct clients. The proxy owns encoding on its listener (app.ts).
  const compressDirect = compress({ threshold: 1024 });
  const compressUi: MiddlewareHandler<AppEnv> = (c, next) =>
    c.env?.listener === "proxy" ? next() : compressDirect(c, next);

  app.use("/assets/*", compressUi, async (c, next) => {
    await next();
    if (c.res.status === 200) c.res.headers.set("cache-control", IMMUTABLE_CACHE);
  });
  app.use("/assets/*", serveStatic({ root: uiDir }));
  // The push service worker lives at the site root so its scope is the whole site. It is never cached for long,
  // or a fixed worker would take days to reach people.
  const worker = join(uiDir, "sw.js");
  app.get("/sw.js", (c) => {
    if (!existsSync(worker)) return c.text("Not found", 404);
    return c.body(readFileSync(worker), 200, {
      "content-type": "text/javascript; charset=utf-8",
      "service-worker-allowed": "/",
      "cache-control": "no-cache",
    });
  });
  app.get("*", compressUi, async (c, next) => {
    const path = c.req.path;
    if (path.startsWith("/api/") || path.startsWith("/mcp") || path.startsWith("/hooks/")) return next();
    if (/\.[a-z0-9]+$/i.test(path)) return serveStatic({ root: uiDir })(c, next);
    c.header("cache-control", "no-cache");
    return c.html(currentIndex());
  });
}
