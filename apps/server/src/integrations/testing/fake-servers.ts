import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export interface FakeMcp {
  url: string;
  origin: string;
  /** Every tool call the server received: name, arguments and the Authorization header it came with. */
  calls: { name: string; args: unknown; authorization: string | undefined }[];
  /** The authorization server's side, for OAuth tests. */
  oauth: {
    registrations: Record<string, unknown>[];
    authorizeUrls: URL[];
    tokenRequests: URLSearchParams[];
    /** Makes the current access token stop working, as if it expired. */
    expireAccessToken(): void;
    /** Makes the refresh token stop working too. */
    revokeRefreshToken(): void;
    /** What the "browser" does: approve a sign-in URL and get the redirect back. */
    approve(authorizeUrl: string): { code: string; state: string };
  };
  close(): Promise<void>;
}

export interface FakeMcpOptions {
  /** Accept only this exact Authorization header (an API-key server). */
  requireHeader?: { name: string; value: string };
  /**
   * Run as an OAuth-protected server with its own authorization server. `registration: false` leaves out the
   * registration endpoint; `metadataDocument` says it takes a client metadata document's address as a client ID.
   */
  oauth?: boolean | { registration?: boolean; metadataDocument?: boolean };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
    });
    req.on("end", () => resolve(data));
  });
}

/** A real MCP server (the SDK's) on loopback, with an optional fake OAuth authorization server beside it. */
export async function startFakeMcp(options: FakeMcpOptions = {}): Promise<FakeMcp> {
  const calls: FakeMcp["calls"] = [];
  const registrations: Record<string, unknown>[] = [];
  const authorizeUrls: URL[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const codes = new Map<string, { challenge: string; redirect: string }>();
  let accessToken: string | undefined;
  let refreshToken: string | undefined;
  let issued = 0;
  let origin = "";
  const oauthOptions = typeof options.oauth === "object" ? options.oauth : {};

  const build = (authorization: string | undefined) => {
    const server = new McpServer({ name: "fixture-notes", version: "1.0.0" });
    server.registerTool(
      "echo",
      {
        description: "Repeats the text.",
        inputSchema: { text: z.string() },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ text }) => {
        calls.push({ name: "echo", args: { text }, authorization });
        return { content: [{ type: "text", text: `echo: ${text}` }] };
      },
    );
    server.registerTool(
      "create_note",
      {
        description: "Saves a note.",
        inputSchema: { title: z.string(), body: z.string().optional() },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      async (args) => {
        calls.push({ name: "create_note", args, authorization });
        return {
          content: [{ type: "text", text: `saved ${args.title}` }],
          structuredContent: { id: "note-1" },
        };
      },
    );
    server.registerTool("fail", { description: "Always reports an error.", inputSchema: {} }, async () => {
      calls.push({ name: "fail", args: {}, authorization });
      return { isError: true, content: [{ type: "text", text: "nothing to see" }] };
    });
    return server;
  };

  const json = (
    res: http.ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ) => {
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
  };

  const http_ = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    if (options.oauth) {
      if (
        url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
        url.pathname === "/.well-known/oauth-protected-resource"
      ) {
        return json(res, 200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, 200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          ...(oauthOptions.registration === false ? {} : { registration_endpoint: `${origin}/register` }),
          ...(oauthOptions.metadataDocument ? { client_id_metadata_document_supported: true } : {}),
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/register" && req.method === "POST" && oauthOptions.registration !== false) {
        const metadata = JSON.parse(await readBody(req)) as Record<string, unknown>;
        registrations.push(metadata);
        return json(res, 201, { ...metadata, client_id: "client-1" });
      }
      if (url.pathname === "/token" && req.method === "POST") {
        const form = new URLSearchParams(await readBody(req));
        tokenRequests.push(form);
        if (form.get("grant_type") === "authorization_code") {
          const entry = codes.get(form.get("code") ?? "");
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (!entry || entry.challenge !== challenge || form.get("redirect_uri") !== entry.redirect) {
            return json(res, 400, { error: "invalid_grant" });
          }
          codes.delete(form.get("code") as string);
        } else if (form.get("grant_type") === "refresh_token") {
          if (!refreshToken || form.get("refresh_token") !== refreshToken)
            return json(res, 400, { error: "invalid_grant" });
        } else return json(res, 400, { error: "unsupported_grant_type" });
        issued++;
        accessToken = `at-${issued}`;
        refreshToken = refreshToken ?? "rt-1";
        return json(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: refreshToken,
        });
      }
    }
    if (url.pathname !== "/mcp") return json(res, 404, { error: "not found" });

    const authorization = req.headers.authorization;
    if (
      options.requireHeader &&
      req.headers[options.requireHeader.name.toLowerCase()] !== options.requireHeader.value
    ) {
      return json(res, 401, { error: "bad key" });
    }
    if (options.oauth && (!accessToken || authorization !== `Bearer ${accessToken}`)) {
      return json(
        res,
        401,
        { error: "unauthorized" },
        {
          "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        },
      );
    }
    const body = req.method === "POST" ? JSON.parse(await readBody(req)) : undefined;
    const server = build(authorization);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((r) => http_.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(http_.address() as AddressInfo).port}`;

  return {
    url: `${origin}/mcp`,
    origin,
    calls,
    oauth: {
      registrations,
      authorizeUrls,
      tokenRequests,
      expireAccessToken: () => {
        accessToken = undefined;
      },
      revokeRefreshToken: () => {
        refreshToken = undefined;
        accessToken = undefined;
      },
      approve(authorizeUrl: string) {
        const u = new URL(authorizeUrl);
        authorizeUrls.push(u);
        const code = randomBytes(8).toString("hex");
        codes.set(code, {
          challenge: u.searchParams.get("code_challenge") ?? "",
          redirect: u.searchParams.get("redirect_uri") ?? "",
        });
        return { code, state: u.searchParams.get("state") ?? "" };
      },
    },
    close: () =>
      new Promise<void>((r) => {
        http_.closeAllConnections();
        http_.close(() => r());
      }),
  };
}
