import type { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ApiError, accountTools } from "@turnpanel/api";
import { AddonClient, type AddonEndpoint } from "../client.js";
import type {
  AddonAccount,
  AddonFeature,
  AddonHostedModel,
  AddonSearchAnswer,
  AddonTunnelStatus,
  AddonUsage,
  SignInRedeemed,
  TelemetryBatch,
} from "../protocol.js";

/**
 * A fake TurnPanel add-on (addon.md §10): the real protocol over a real socket, with canned answers standing
 * in for TurnPanel's services. Tests change `state` to play out what those services would say, and read
 * `requests` to see what core sent.
 */

export interface FakeAddonState {
  version: string;
  protocol: number;
  features: AddonFeature[];
  /** The device flow: what the next poll answers. */
  device: "pending" | "slow_down" | "denied" | "expired" | "connected";
  /** The account token the device flow hands out, and the only one the fake accepts. */
  token: string;
  /** The TurnPanel account that approves a Sign in with TurnPanel request (identity.md section 3.1). */
  signInUser: SignInRedeemed;
  /** Requests the fake started, by id, with what they were started with. Tests play the site's approval with `signInCode`. */
  signInRequests: Record<
    string,
    {
      returnTo: string;
      codeChallenge: string;
      purpose: string;
      workspaceName: string;
      used: boolean;
      from?: string;
      loginHint?: string;
      switchAccount?: boolean;
    }
  >;
  /** Tokens the fake has been told to revoke. */
  revoked: string[];
  account: AddonAccount;
  /** When set, every call that reaches TurnPanel's services answers this. */
  servicesDown: boolean;
  hostedModels: AddonHostedModel[];
  hostedLimitCents: number | null;
  usage: AddonUsage;
  search: AddonSearchAnswer;
  /** When set, search answers rate_limited with this reset time. */
  searchLimitedUntil: string | null;
  tunnel: AddonTunnelStatus;
  /** The account's licence and the address it holds (null before a name is claimed); null: no licence at all. */
  licence: { licence: string; hostname: string | null } | null;
  /** Names the tunnel service holds for someone else, so a check or claim of one is refused. */
  takenNames: string[];
  /**
   * Offers of the licence's name (migration.md section 8.2), by token: the name, the licence key hash that may take
   * it (or null), and the licence that took it. Accepting with a licence other than the fake's moves the name off it.
   */
  transferOffers: Record<
    string,
    { hostname: string; toLicenceKeyHash: string | null; usedBy: string | null }
  >;
  /** The licence's own domains, as the tunnel service holds them. */
  domains: { hostname: string; state: "awaiting_payment" | "pending" | "active" | "failed" }[];
  /** Every call but hello waits this long before answering, to play a slow request. */
  delayMs: number;
  /** Batches the fake accepted for delivery to "TurnPanel", with the account header each carried. */
  telemetry: { batch: TelemetryBatch; account: string | undefined }[];
  /** When set, telemetry delivery answers `unavailable`. */
  telemetryDown: boolean;
  /** Reports the fake accepted, and the reference it answers with. */
  supportReports: { report: unknown; account: string | undefined }[];
  supportReference: string;
  /** Mail the bridge accepted (addon.md section 9a), with the account header each carried. */
  mail: { message: Record<string, unknown>; account: string | undefined }[];
  /** When set, mail answers rate_limited with this reset time. */
  mailLimitedUntil: string | null;
  /** When set, mail answers forbidden with this reason (`not_cloud`, `suppressed`, `not_allowed`). */
  mailRefused: string | null;
  /** The marketplace's read API, by path after `/v1/marketplace/` (query included), or a function of it. */
  marketplace: Record<string, MarketplaceAnswer> | ((path: string) => MarketplaceAnswer | undefined);
}

export interface MarketplaceAnswer {
  status?: number;
  body: unknown;
  contentType?: string;
}

export interface FakeRequest {
  method: string;
  path: string;
  account: string | undefined;
  authorized: boolean;
  body: Record<string, unknown>;
}

export interface FakeAddon {
  endpoint: AddonEndpoint;
  state: FakeAddonState;
  requests: FakeRequest[];
  /** Requests to one path. */
  calls(path: string): FakeRequest[];
  close(): Promise<void>;
}

/** The code TurnPanel's site would hand back for a request once the person approved it. */
export function signInCode(requestId: string): string {
  return `code-${requestId}`;
}

export function defaultFakeState(): FakeAddonState {
  return {
    version: "1.0.0",
    protocol: 1,
    features: [
      "account",
      "signin",
      "hosted",
      "web",
      "tunnel",
      "tunnel-address",
      "tunnel-domains",
      "tunnel-transfer",
      "tunnel-machines",
      "marketplace",
      "telemetry",
      "support",
      "mail",
    ],
    device: "pending",
    token: "acct-token-example-1",
    signInUser: { userId: "tpu_sam_1", email: "sam@example.org", name: "Sam Rivera" },
    signInRequests: {},
    revoked: [],
    account: {
      userId: "tpu_sam_1",
      email: "sam@example.org",
      plan: "pro",
      features: {
        hostedModels: { available: true },
        webSearch: {
          available: true,
          allowance: { usedPct: 10, resetAtUtc: "2026-10-27T00:00:00Z", limited: false, tier: "pro" },
        },
        tunnel: { available: true },
        telemetryLink: { available: false, reason: "not_configured" },
      },
    },
    servicesDown: false,
    hostedModels: [
      {
        id: "tp-large",
        name: "TurnPanel Large",
        contextLength: 65536,
        capabilities: { tools: true, vision: false, reasoning: false },
      },
    ],
    hostedLimitCents: 5000,
    usage: {
      period: "2026-10",
      spentCents: 120,
      limitCents: 5000,
      byModel: [{ model: "tp-large", spentCents: 120 }],
    },
    search: {
      answer: "First frost is usually in mid October.",
      results: [
        {
          title: "Frost dates",
          url: "https://garden.example.org/frost",
          snippet: "First frost is mid October.",
          published: "2026-10-01",
        },
      ],
    },
    searchLimitedUntil: null,
    tunnel: { state: "off", since: "2026-10-26T00:00:00Z" },
    licence: { licence: "lic-example-123", hostname: "sam-studio.tunnel.example.org" },
    takenNames: ["taken-name"],
    transferOffers: {},
    domains: [],
    marketplace: {},
    telemetry: [],
    telemetryDown: false,
    supportReports: [],
    supportReference: "TP-1234",
    mail: [],
    mailLimitedUntil: null,
    mailRefused: null,
    delayMs: 0,
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const error = (res: ServerResponse, status: number, code: string, message: string, details?: unknown) =>
  send(res, status, { code, message, ...(details ? { details } : {}) });

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The fake add-on's request handler, over whatever server it is mounted on. */
function handler(state: FakeAddonState, token: string, requests: FakeRequest[]) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const account = req.headers["x-turnpanel-account"] as string | undefined;
    const authorized = req.headers.authorization === `Bearer ${token}`;
    requests.push({ method: req.method ?? "GET", path: req.url ?? "/", account, authorized, body });
    if (!authorized) return error(res, 403, "forbidden", "This add-on answers only TurnPanel.");

    const needsAccount = () => {
      if (!account || account !== state.token || state.revoked.includes(account)) {
        error(res, 401, "account_required", "The TurnPanel account token isn't valid. Connect again.");
        return false;
      }
      if (state.servicesDown) {
        error(res, 503, "unavailable", "TurnPanel's services can't be reached right now.");
        return false;
      }
      return true;
    };

    if (path !== "/v1/hello" && state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs));
    if (path === "/v1/hello") {
      return send(res, 200, {
        name: "turnpanel-addon",
        version: state.version,
        protocol: state.protocol,
        features: state.features,
      });
    }

    // ---- account
    if (path === "/v1/account/device/start" && req.method === "POST") {
      if (state.servicesDown) return error(res, 503, "unavailable", "TurnPanel's services can't be reached.");
      return send(res, 200, {
        deviceCode: "dev-code-1",
        userCode: "ABCD-EFGH",
        verificationUri: "https://account.example.org/link",
        verificationUriComplete: "https://account.example.org/link?code=ABCD-EFGH",
        intervalSeconds: 5,
        expiresInSeconds: 600,
      });
    }
    if (path === "/v1/account/device/poll" && req.method === "POST") {
      if (state.servicesDown) return error(res, 503, "unavailable", "TurnPanel's services can't be reached.");
      if (body.deviceCode !== "dev-code-1") return error(res, 404, "not_found", "No such sign-in.");
      return send(
        res,
        200,
        state.device === "connected" ? { status: "connected", token: state.token } : { status: state.device },
      );
    }
    if (path === "/v1/account" && req.method === "GET") {
      if (!needsAccount()) return;
      return send(res, 200, state.account);
    }
    if (path === "/v1/account/disconnect" && req.method === "POST") {
      if (!needsAccount()) return;
      state.revoked.push(account as string);
      return send(res, 200, { ok: true });
    }
    if (path === "/v1/account/signin/start" && req.method === "POST") {
      if (!needsAccount()) return;
      if (
        typeof body.returnTo !== "string" ||
        typeof body.codeChallenge !== "string" ||
        (body.purpose !== "signin" && body.purpose !== "link" && body.purpose !== "accept_invite") ||
        typeof body.workspaceName !== "string"
      )
        return error(
          res,
          400,
          "invalid_input",
          "start needs returnTo, codeChallenge, purpose and workspaceName.",
        );
      const requestId = `sir_${Object.keys(state.signInRequests).length + 1}`;
      state.signInRequests[requestId] = {
        returnTo: body.returnTo,
        codeChallenge: body.codeChallenge,
        purpose: body.purpose,
        workspaceName: body.workspaceName,
        used: false,
        ...(typeof body.from === "string" ? { from: body.from } : {}),
        ...(typeof body.loginHint === "string" ? { loginHint: body.loginHint } : {}),
        ...(body.switchAccount === true ? { switchAccount: true } : {}),
      };
      return send(res, 200, {
        requestId,
        authorizeUrl: `https://account.example.org/authorize?request=${requestId}`,
        expiresInSeconds: 600,
      });
    }
    if (path === "/v1/account/signin/redeem" && req.method === "POST") {
      if (!needsAccount()) return;
      const request = typeof body.requestId === "string" ? state.signInRequests[body.requestId] : undefined;
      const verifier = typeof body.codeVerifier === "string" ? body.codeVerifier : "";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      if (
        !request ||
        request.used ||
        body.code !== signInCode(body.requestId as string) ||
        challenge !== request.codeChallenge
      )
        return error(res, 403, "forbidden", "That sign-in code isn't valid. Start again.");
      request.used = true;
      return send(res, 200, state.signInUser);
    }
    if (path === "/v1/account/hosted-limit" && req.method === "PUT") {
      if (!needsAccount()) return;
      const cents = body.monthlyLimitCents;
      if (typeof cents !== "number" || cents < 0)
        return error(res, 400, "invalid_input", "The limit is a whole number of cents.");
      state.hostedLimitCents = cents;
      state.usage.limitCents = cents;
      return send(res, 200, { monthlyLimitCents: cents });
    }
    if (path === "/v1/account/usage" && req.method === "GET") {
      if (!needsAccount()) return;
      return send(res, 200, state.usage);
    }

    // ---- hosted models
    if (path === "/v1/hosted/models" && req.method === "GET") {
      if (!needsAccount()) return;
      return send(res, 200, { data: state.hostedModels });
    }
    if (path === "/v1/hosted/chat/completions" && req.method === "POST") {
      if (!needsAccount()) return;
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello " } }] })}\n\n`);
        // The rest comes later, as a model's would, so a reader can tell a stream passed through from one buffered.
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, 50);
        return;
      }
      return send(res, 200, {
        choices: [{ message: { role: "assistant", content: "hello" } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      });
    }
    if (path === "/v1/hosted/embeddings" && req.method === "POST") {
      if (!needsAccount()) return;
      return send(res, 200, { data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 3 } });
    }

    // ---- web search
    if (path === "/v1/web/search" && req.method === "POST") {
      if (!needsAccount()) return;
      if (state.searchLimitedUntil)
        return error(res, 429, "rate_limited", "The search allowance is used up.", {
          resetAtUtc: state.searchLimitedUntil,
        });
      return send(res, 200, state.search);
    }

    // ---- tunnel
    if (path === "/v1/tunnel/licence" && req.method === "POST") {
      if (!needsAccount()) return;
      if (!state.licence) return error(res, 503, "unavailable", "TurnPanel's licence service answered 503.");
      return send(res, 200, state.licence);
    }
    if (path === "/v1/tunnel/start" && req.method === "POST") {
      if (typeof body.licence !== "string" || typeof body.forward !== "string")
        return error(res, 400, "invalid_input", "start needs a licence and where to forward to.");
      state.tunnel = {
        state: "connected",
        address: state.licence?.hostname ?? "tunnel.example.org",
        since: new Date().toISOString(),
      };
      return send(res, 200, { ok: true });
    }
    if (path === "/v1/tunnel/stop" && req.method === "POST") {
      state.tunnel = { state: "off", since: new Date().toISOString() };
      return send(res, 200, { ok: true });
    }
    if (path === "/v1/tunnel/status" && req.method === "GET") return send(res, 200, state.tunnel);
    if (path.startsWith("/v1/tunnel/domains") && req.method === "POST") {
      if (body.licence !== state.licence?.licence)
        return error(res, 403, "forbidden", "The tunnel service doesn't accept this licence any more.");
      const target = state.licence?.hostname ?? null;
      const view = (d: FakeAddonState["domains"][number]) => ({
        hostname: d.hostname,
        target,
        paid: d.state !== "awaiting_payment",
        state: d.state,
        records: target ? [{ type: "CNAME", name: d.hostname, value: target }] : [],
        error: null,
        createdAt: 1,
      });
      const hostname = typeof body.hostname === "string" ? body.hostname.trim().toLowerCase() : "";
      const action = path.slice("/v1/tunnel/domains".length);
      if (action === "/add") {
        if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(hostname))
          return error(res, 400, "invalid_input", "That isn't a domain name.");
        if (!state.domains.some((d) => d.hostname === hostname))
          state.domains.push({ hostname, state: "awaiting_payment" });
        const added = state.domains.find((d) => d.hostname === hostname) as FakeAddonState["domains"][number];
        return send(res, 200, { ...view(added), payUrl: "https://pay.example.test/domains" });
      }
      if (action === "/remove") {
        const had = state.domains.length;
        state.domains = state.domains.filter((d) => d.hostname !== hostname);
        return send(res, 200, { removed: state.domains.length < had });
      }
      return send(res, 200, { domains: state.domains.map(view), payUrl: "https://pay.example.test/domains" });
    }
    if (path === "/v1/tunnel/transfer/offer" && req.method === "POST") {
      if (body.licence !== state.licence?.licence)
        return error(res, 403, "forbidden", "The tunnel service doesn't accept this licence any more.");
      const held = state.licence?.hostname;
      if (!held)
        return error(res, 404, "not_found", "This licence has no address to offer.", { reason: "no_tunnel" });
      const offer = `tpto1.fake-${Object.keys(state.transferOffers).length + 1}`;
      state.transferOffers[offer] = {
        hostname: held,
        toLicenceKeyHash: typeof body.toLicenceKeyHash === "string" ? body.toLicenceKeyHash : null,
        usedBy: null,
      };
      return send(res, 200, { offer, expiresAt: Date.now() + 900_000 });
    }
    if (path === "/v1/tunnel/transfer/accept" && req.method === "POST") {
      const offer = typeof body.offer === "string" ? state.transferOffers[body.offer] : undefined;
      if (!offer)
        return error(res, 404, "not_found", "That offer isn't known.", { reason: "offer_not_found" });
      if (offer.usedBy)
        return error(res, 409, "conflict", "That offer has been used.", { reason: "offer_used" });
      const licence = typeof body.licence === "string" ? body.licence : "";
      if (
        offer.toLicenceKeyHash &&
        offer.toLicenceKeyHash !== createHash("sha256").update(licence).digest("hex")
      )
        return error(res, 403, "forbidden", "That offer was made for another licence.", {
          reason: "wrong_licence",
        });
      offer.usedBy = licence;
      if (state.licence && licence !== state.licence.licence) state.licence.hostname = null;
      return send(res, 200, {
        endpoint: { subdomain: offer.hostname.split(".")[0], hostname: offer.hostname },
        domains: state.domains.map((d) => d.hostname),
      });
    }
    if (path.startsWith("/v1/tunnel/address") && req.method === "POST") {
      // The tunnel service's name rules, as far as a test needs them: `<name>.tunnel.example.org`.
      if (body.licence !== state.licence?.licence)
        return error(res, 403, "forbidden", "The tunnel service doesn't accept this licence any more.");
      const name = typeof body.name === "string" ? body.name.trim().toLowerCase() : "";
      const hostname = `${name}.tunnel.example.org`;
      const held = state.licence?.hostname ?? null;
      const taken = state.takenNames.includes(name);
      const action = path.slice("/v1/tunnel/address".length);
      if (action === "")
        return send(res, 200, { address: held ? { name: held.split(".")[0], hostname: held } : null });
      if (action === "/release") {
        if (state.licence) state.licence.hostname = null;
        return send(res, 200, { ok: true });
      }
      if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(name) || name === "www")
        return error(res, 400, "invalid_input", "That name is reserved.", { reason: "invalid_subdomain" });
      if (action === "/check")
        return send(
          res,
          200,
          taken
            ? { name, hostname, available: false, reason: "That name is taken." }
            : { name, hostname, available: true },
        );
      if (taken) return error(res, 409, "conflict", "That name is taken.", { reason: "subdomain_taken" });
      if (action === "/claim") {
        if (state.licence && !state.licence.hostname) state.licence.hostname = hostname;
        const h = state.licence?.hostname as string;
        return send(res, 200, { address: { name: h.split(".")[0], hostname: h } });
      }
      if (action === "/rename") {
        if (!held) return error(res, 404, "not_found", "This licence has no address yet.");
        if (state.licence) state.licence.hostname = hostname;
        if (state.tunnel.state === "connected") state.tunnel = { ...state.tunnel, address: hostname };
        return send(res, 200, { address: { name, hostname } });
      }
    }

    // ---- telemetry and support reports
    if (path === "/v1/telemetry/events" && req.method === "POST") {
      if (state.telemetryDown || state.servicesDown)
        return error(res, 503, "unavailable", "TurnPanel's services can't be reached right now.");
      const events = Array.isArray(body.events) ? body.events : [];
      if (events.length > 500 || typeof body.installId !== "string")
        return error(res, 400, "invalid_input", "A batch has an installId and at most 500 events.");
      state.telemetry.push({ batch: body as unknown as TelemetryBatch, account });
      return send(res, 200, { accepted: events.length });
    }
    if (path === "/v1/support/reports" && req.method === "POST") {
      if (state.servicesDown)
        return error(res, 503, "unavailable", "TurnPanel's services can't be reached right now.");
      state.supportReports.push({ report: body.report, account });
      return send(res, 200, { id: state.supportReference });
    }

    // ---- the mail bridge
    if (path === "/v1/mail/send" && req.method === "POST") {
      if (!needsAccount()) return;
      const to = body.to;
      if (
        !Array.isArray(to) ||
        to.length === 0 ||
        to.length > 10 ||
        typeof body.subject !== "string" ||
        typeof body.text !== "string"
      )
        return error(res, 400, "invalid_input", "A mail has 1 to 10 recipients, a subject and a text.");
      if (
        body.kind !== "invitation" &&
        body.kind !== "notification" &&
        body.kind !== "test" &&
        !(body.kind === "sign_in_code" && state.features.includes("mail-sign-in-code"))
      )
        return error(res, 403, "forbidden", "TurnPanel doesn't send that kind of mail.", {
          reason: "not_allowed",
        });
      if (state.mailRefused)
        return error(res, 403, "forbidden", "TurnPanel won't send this mail.", { reason: state.mailRefused });
      if (state.mailLimitedUntil)
        return error(res, 429, "rate_limited", "The mail allowance is used up.", {
          resetAtUtc: state.mailLimitedUntil,
          kind: body.kind,
        });
      state.mail.push({ message: body, account });
      return send(res, 200, { id: `mail_${state.mail.length}` });
    }

    // ---- marketplace
    if (path.startsWith("/v1/marketplace/") && req.method === "GET") {
      const rest = (req.url ?? "").slice("/v1/marketplace/".length);
      const m = state.marketplace;
      const hit = typeof m === "function" ? m(rest) : (m[rest] ?? m[rest.split("?")[0] ?? ""]);
      if (!hit) return error(res, 404, "not_found", "The marketplace has no such extension.");
      if (typeof hit.body === "string") {
        res.writeHead(hit.status ?? 200, { "content-type": hit.contentType ?? "application/json" });
        return res.end(hit.body);
      }
      if (hit.body instanceof Uint8Array) {
        res.writeHead(hit.status ?? 200, {
          "content-type": hit.contentType ?? "application/gzip",
          "content-length": String(hit.body.length),
        });
        return res.end(Buffer.from(hit.body));
      }
      return send(res, hit.status ?? 200, hit.body);
    }

    return error(res, 404, "not_found", `No such call: ${req.method} ${path}.`);
  };
}

/**
 * Starts the fake on a Unix socket (or on loopback TCP when `tcp` is set, as on Windows). `socketPath` lets a
 * test, or a fake process the manager starts, choose where it listens.
 */
export async function startFakeAddon(
  o: {
    token?: string;
    socketPath?: string;
    tcp?: boolean;
    /** With `tcp`, the port to listen on (0 for any). */
    port?: number;
    state?: Partial<FakeAddonState>;
  } = {},
): Promise<FakeAddon> {
  const state = { ...defaultFakeState(), ...o.state };
  const token = o.token ?? "control-token-example";
  const requests: FakeRequest[] = [];
  const server: Server = createServer((req, res) => {
    void handler(
      state,
      token,
      requests,
    )(req, res).catch((err) => {
      if (!res.headersSent) error(res, 500, "unavailable", (err as Error).message);
    });
  });
  let dir: string | undefined;
  let endpoint: AddonEndpoint;
  if (o.tcp || process.platform === "win32") {
    await new Promise<void>((r) => server.listen(o.port ?? 0, "127.0.0.1", r));
    endpoint = { host: "127.0.0.1", port: (server.address() as AddressInfo).port, token };
  } else {
    let socketPath = o.socketPath;
    if (!socketPath) {
      dir = mkdtempSync(join(tmpdir(), "tp-fa-"));
      socketPath = join(dir, "a.sock");
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    endpoint = { socketPath, token };
  }
  return {
    endpoint,
    state,
    requests,
    calls: (path) => requests.filter((r) => r.path === path),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          if (dir) rmSync(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}

/** A client wired straight to a fake, for the callers' tests. `present` false plays a build with no add-on. */
export function fakeAddonClient(fake: FakeAddon | undefined): AddonClient {
  return new AddonClient({
    target: () =>
      fake
        ? {
            endpoint: fake.endpoint,
            hello: {
              name: "turnpanel-addon",
              version: fake.state.version,
              protocol: 1,
              features: fake.state.features,
            },
            begin: () => () => undefined,
          }
        : undefined,
    presence: () => (fake ? "present" : "absent"),
    missing: () => new ApiError("unavailable", accountTools.ADDON_MISSING),
  });
}

/** One add-on "process" the fake spawn started. */
export interface FakeProcess {
  binary: string;
  args: string[];
  token: string;
  fake: FakeAddon | undefined;
  /** Plays a crash: the fake stops answering and the process exits with code 1. */
  crash(): Promise<void>;
  exited: boolean;
}

/**
 * Stands in for `child_process.spawn` when the add-on manager starts the add-on: it reads `serve --socket <path>`
 * (or `--listen host:port`) and the control token from the environment, as the real add-on does, and runs a fake
 * add-on there in this process. `onStart` can change each fake's state; returning "fail" plays a binary that
 * exits at once.
 */
export function fakeAddonSpawn(
  o: { onStart?: (p: FakeProcess, index: number) => Partial<FakeAddonState> | "fail" | undefined } = {},
) {
  const started: FakeProcess[] = [];
  const spawn = ((binary: string, args: readonly string[], opts?: { env?: Record<string, string> }) => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
      signalCode: string | null;
      pid: number;
      stdout: PassThrough;
      stderr: PassThrough;
      kill(signal?: string): boolean;
    };
    child.exitCode = null;
    child.signalCode = null;
    child.pid = 40_000 + started.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const at = (flag: string) => {
      const i = args.indexOf(flag);
      return i >= 0 ? args[i + 1] : undefined;
    };
    const proc: FakeProcess = {
      binary,
      args: [...args],
      token: opts?.env?.TURNPANEL_ADDON_TOKEN ?? "",
      fake: undefined,
      exited: false,
      crash: async () => {
        await proc.fake?.close();
        exit(1, null);
      },
    };
    const exit = (code: number | null, signal: string | null) => {
      if (proc.exited) return;
      proc.exited = true;
      child.exitCode = code;
      child.signalCode = signal;
      child.emit("exit", code, signal);
    };
    child.kill = (signal = "SIGTERM") => {
      void (proc.fake?.close() ?? Promise.resolve()).then(() => exit(null, signal));
      return true;
    };
    const index = started.length;
    started.push(proc);
    const change = o.onStart?.(proc, index);
    if (change === "fail") {
      setImmediate(() => {
        child.stderr.write("fake add-on: refusing to start\n");
        exit(2, null);
      });
      return child;
    }
    // A downloaded add-on is named after its version; the fake says that version in its hello.
    const named = /turnpanel-addon-([^/\\]+?)(\.exe)?$/.exec(binary)?.[1];
    const state = { ...(named ? { version: named } : {}), ...(change ?? {}) };
    const listen = at("--listen");
    const socketPath = at("--socket");
    void startFakeAddon({
      token: proc.token,
      ...(socketPath ? { socketPath } : {}),
      ...(listen ? { tcp: true, port: Number(listen.split(":")[1]) } : {}),
      state,
    }).then(
      (fake) => {
        proc.fake = fake;
        if (proc.exited) void fake.close();
      },
      (err: Error) => {
        child.stderr.write(`${err.message}\n`);
        exit(3, null);
      },
    );
    return child;
  }) as unknown as typeof nodeSpawn;
  return { spawn, started };
}
