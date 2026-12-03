import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ApiError, moveTools } from "@turnpanel/api";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import type { MoveSource } from "./source.js";
import type { MoveTarget } from "./target.js";

/**
 * The move's HTTP routes (migration.md section 9). The source's for the target (`/api/v1/move/*`), signed with the
 * move's scheme (section 3.2) and answered signed with the move key; and the target's setup routes
 * (`/api/v1/setup/move*`), for a fresh install, guarded as setup's restore is.
 */

export interface MoveRouteDeps {
  source: MoveSource;
  target: MoveTarget;
  dataDir: string;
  eligibility?(): moveTools.SetupMoveEligibility;
  /** Setup's guard: a fresh install, from the machine itself or with the setup link's token. */
  setupGuard(c: Context<AppEnv>, token: string | undefined): void;
}

const signedJson = (a: { body: string; signature: string }) =>
  new Response(a.body, {
    headers: { "Content-Type": "application/json", "X-TurnPanel-Move-Signature": a.signature },
  });

async function read(c: Context<AppEnv>): Promise<{ text: string; path: string }> {
  const url = new URL(c.req.url);
  const text = c.req.method === "GET" || c.req.method === "HEAD" ? "" : await c.req.text();
  return { text, path: `${url.pathname}${url.search}` };
}

function parse<T>(schema: { safeParse(v: unknown): { success: boolean; data?: T } }, text: string): T {
  let raw: unknown;
  try {
    raw = text ? JSON.parse(text) : {};
  } catch {
    throw new ApiError("invalid_input", "That isn't JSON.");
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ApiError("invalid_input", "That request isn't what a move sends.");
  return r.data as T;
}

export function mountMoveRoutes(app: Hono<AppEnv>, d: MoveRouteDeps): void {
  const { source, target } = d;

  // -- the source's, for the target ------------------------------------------------------------------------------------

  app.post("/api/v1/move/hello", async (c) => {
    const { text, path } = await read(c);
    const row = source.verify(
      { method: "POST", path, body: text, headers: c.req.raw.headers },
      { hello: true },
    );
    const input = parse<moveTools.MoveHelloInput>(moveTools.moveHelloInput, text);
    return signedJson(source.hello(row, input, c.get("origin")?.ip));
  });

  app.get("/api/v1/move/state", async (c) => {
    const { text, path } = await read(c);
    // Also for a move that ended before its switch, so the target learns it (and goes back to fresh) rather than waiting.
    const row = source.verify(
      { method: "GET", path, body: text, headers: c.req.raw.headers },
      { endedOk: true },
    );
    return signedJson(source.state(row));
  });

  app.post("/api/v1/move/progress", async (c) => {
    const { text, path } = await read(c);
    const row = source.verify({ method: "POST", path, body: text, headers: c.req.raw.headers });
    await source.progress(row, parse(moveTools.moveProgressInput, text));
    return c.json({ ok: true });
  });

  app.post("/api/v1/move/started", async (c) => {
    const { text, path } = await read(c);
    const row = source.verify({ method: "POST", path, body: text, headers: c.req.raw.headers });
    return signedJson(await source.started(row, parse(moveTools.moveStartedInput, text)));
  });

  app.post("/api/v1/move/undone", async (c) => {
    const { text, path } = await read(c);
    const row = source.verify({ method: "POST", path, body: text, headers: c.req.raw.headers });
    await source.undone(row);
    return c.json({ ok: true });
  });

  const restic = async (c: Context<AppEnv>) => {
    const { path } = await read(c);
    let row: ReturnType<MoveSource["verify"]>;
    try {
      row = source.verify({ method: c.req.method, path, body: "", headers: c.req.raw.headers });
    } catch {
      return new Response(null, { status: 401 });
    }
    const rest = new URL(c.req.url).pathname.slice("/api/v1/move/restic".length) || "/";
    return source.restic(row, c.req.method, rest, c.req.raw.headers);
  };
  app.on(["GET", "HEAD"], "/api/v1/move/restic/*", restic);
  app.on(["POST", "PUT", "DELETE"], "/api/v1/move/restic/*", () => new Response(null, { status: 405 }));

  // -- the target's setup routes -----------------------------------------------------------------------------------------

  app.get("/api/v1/setup/move/eligibility", (c) =>
    c.json(d.eligibility?.() ?? { eligible: false, personal: false, reason: "Receiving is unavailable." }),
  );

  app.post("/api/v1/setup/move/import-file", (c) => {
    d.setupGuard(c, c.req.query("setupToken") ?? c.req.header("x-turnpanel-setup-token"));
    target.importFile();
    return c.json(target.status());
  });

  app.get("/api/v1/setup/move", (c) => c.json(target.status()));

  app.post("/api/v1/setup/move/open", async (c) => {
    const body = parse<{ code: string; setupToken?: string }>(
      moveTools.setupMoveOpenInput,
      await c.req.text(),
    );
    d.setupGuard(c, body.setupToken ?? c.req.query("setupToken"));
    return c.json(await target.open(body.code));
  });

  app.post("/api/v1/setup/move/open-file", async (c) => {
    const code = c.req.query("code") ?? c.req.header("x-turnpanel-move-code") ?? "";
    d.setupGuard(c, c.req.query("setupToken") ?? c.req.header("x-turnpanel-setup-token"));
    if (!code) throw new ApiError("invalid_input", "Give the move's code with its file.");
    const dir = join(d.dataDir, "run", "move");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `upload-${Date.now()}.tpmove`);
    try {
      if (!c.req.raw.body) throw new ApiError("invalid_input", "Send the move file as the body.");
      await pipeline(Readable.fromWeb(c.req.raw.body as never), createWriteStream(file, { mode: 0o600 }));
      return c.json(await target.openFile(code, file));
    } finally {
      rmSync(file, { force: true });
    }
  });

  app.post("/api/v1/setup/move/abandon", (c) => {
    d.setupGuard(c, c.req.query("setupToken") ?? c.req.header("x-turnpanel-setup-token"));
    return c.json(target.abandon());
  });
}
