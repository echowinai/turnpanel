import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "@turnpanel/config";
import { type RunningServer, type ServerOptions, startServer } from "../server.js";
import { ownProxyPort } from "./proxy-env.js";

export const OWNER = { name: "Sam Rivera", email: "sam@example.org", password: "lantern-orchard-91-kettle" };

export interface ApiResult<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export interface OwnerServer {
  server: RunningServer;
  dataDir: string;
  /** A call as the signed-in owner. */
  api<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>>;
  /** A registry tool as the owner; space tools take the space id. */
  tool<T = unknown>(name: string, input?: unknown, space?: string): Promise<ApiResult<T>>;
  cookie(): string;
}

/** A whole server in a temp folder with a signed-in owner, for end-to-end tests. */
export async function startOwnerServer(
  opts: {
    env?: Record<string, string>;
    server?: Partial<ServerOptions>;
    dataDir?: string;
    secretKey?: Buffer;
    /** False skips the owner's password sign-in (Personal has none), which also spares Better Auth's sign-in limit. */
    signIn?: boolean;
  } = {},
): Promise<OwnerServer> {
  const dataDir = opts.dataDir ?? mkdtempSync(join(tmpdir(), "tp-owner-e2e-"));
  const server = await startServer({
    config: loadServerConfig({
      env: { TURNPANEL_DATA_DIR: dataDir, ...ownProxyPort, ...opts.env },
      platform: "darwin",
      home: dataDir,
    }),
    secretKey: opts.secretKey ?? randomBytes(32),
    listen: "127.0.0.1:0",
    log: () => {},
    ...opts.server,
  });
  let cookie = "";
  async function api<T = unknown>(path: string, body?: unknown): Promise<ApiResult<T>> {
    const res = await fetch(`${server.url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", origin: server.url, cookie },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T, headers: res.headers };
  }
  const tool = <T = unknown>(name: string, input: unknown = {}, space?: string) =>
    api<T>(space ? `/api/v1/spaces/${space}/tools/${name}` : `/api/v1/tools/${name}`, input);
  const owned = (await api("/api/v1/setup")).body as { needsOwner: boolean };
  if (owned.needsOwner) await api("/api/v1/setup", OWNER);
  if (opts.signIn !== false) {
    const signedIn = await api("/api/auth/sign-in/email", { email: OWNER.email, password: OWNER.password });
    cookie = (signedIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  }
  return { server, dataDir, api, tool, cookie: () => cookie };
}

export const waitFor = async (check: () => Promise<boolean> | boolean, ms = 10_000, what = "condition") => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};
