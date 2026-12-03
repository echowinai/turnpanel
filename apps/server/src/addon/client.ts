import { request as httpRequest, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { ApiError, ERROR_CODES, type ErrorCode } from "@turnpanel/api";
import {
  ADDON_FEATURES,
  ADDON_PROTOCOL,
  type AddonAccount,
  type AddonErrorBody,
  type AddonFeature,
  type AddonHello,
  type AddonHostedModel,
  type AddonSearchAnswer,
  type AddonSearchRequest,
  type AddonTunnelAddress,
  type AddonTunnelDomain,
  type AddonTunnelLicence,
  type AddonTunnelNameCheck,
  type AddonTunnelStatus,
  type AddonTunnelTransfer,
  type AddonTunnelTransferOffer,
  type AddonUsage,
  type DevicePoll,
  type DeviceStart,
  type MailSendRequest,
  type SignInPurpose,
  type SignInRedeemed,
  type SignInStart,
  type TelemetryBatch,
} from "./protocol.js";

/** Where a running add-on listens and the control token it accepts (addon.md §3). */
export interface AddonEndpoint {
  /** The Unix socket. */
  socketPath?: string;
  /** Loopback TCP, on Windows. */
  host?: string;
  port?: number;
  token: string;
}

/** The add-on the client talks to now. The manager swaps it on an update. */
export interface AddonTarget {
  endpoint: AddonEndpoint;
  hello: AddonHello;
  /** Marks a request in flight on this process, so an update waits for it before stopping the old one. */
  begin(): () => void;
}

/**
 * Why there is no add-on to talk to, for callers that want to say so:
 * - `absent`: this build or node has none (a build from source, or `addon_path` refused);
 * - `air_gap`: air-gapped mode stopped it;
 * - `down`: it should be running but isn't right now (starting, restarting, or stopped after crashes).
 */
export type AddonPresence = "present" | "absent" | "air_gap" | "down";

export interface AddonClientOptions {
  target(): AddonTarget | undefined;
  presence(): AddonPresence;
  /** The plain-words error for when there is no add-on (addon.md §9). */
  missing(): ApiError;
  /** For calls that answer at once. Streams only wait this long for their first byte. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;
/** A hosted model may think for a while before its first token. */
const STREAM_HEADERS_TIMEOUT_MS = 120_000;

interface Call {
  method: "GET" | "POST" | "PUT";
  path: string;
  body?: unknown;
  /** The account token, sent as `X-TurnPanel-Account`. */
  account?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  feature?: AddonFeature;
}

function toApiError(status: number, text: string): ApiError {
  let body: Partial<AddonErrorBody> = {};
  try {
    body = text ? (JSON.parse(text) as AddonErrorBody) : {};
  } catch {
    body = {};
  }
  const message =
    typeof body.message === "string" && body.message
      ? body.message
      : `The TurnPanel add-on answered ${status}. Try again later.`;
  const code = typeof body.code === "string" ? body.code : "";
  const details = body.details && typeof body.details === "object" ? body.details : undefined;
  if (code === "account_required" || code === "plan_required") {
    // Not api.md codes: kept in the details so callers can tell them apart.
    return new ApiError("conflict", message, { ...details, addonCode: code });
  }
  if ((ERROR_CODES as readonly string[]).includes(code)) {
    return new ApiError(code as ErrorCode, message, details);
  }
  return new ApiError("unavailable", message, details);
}

/** Reads a whole answer as text. */
async function readText(res: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of res) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** The add-on's answer headers, as a fetch Headers object. */
function headersOf(res: IncomingMessage): Headers {
  const h = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    // Node has already undone the transfer encoding; passing it on would confuse whoever reads next.
    if (k === "transfer-encoding" || k === "connection" || k === "keep-alive") continue;
    h.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  return h;
}

/**
 * Typed calls to the TurnPanel add-on over its local socket (addon.md). Every call carries the control token;
 * calls that need the account carry the workspace's account token too. Errors come back as `ApiError`s with
 * api.md's codes, in the add-on's own plain words.
 */
export class AddonClient {
  constructor(private readonly o: AddonClientOptions) {}

  /** Whether the add-on is running and offers this feature. */
  has(feature: AddonFeature): boolean {
    return this.o.target()?.hello.features.includes(feature) === true;
  }

  presence(): AddonPresence {
    return this.o.presence();
  }

  /** The running add-on's version, if any. */
  version(): string | null {
    return this.o.target()?.hello.version ?? null;
  }

  /** The error to answer with when there is no add-on, or it lacks the feature. */
  missing(): ApiError {
    return this.o.missing();
  }

  private open(c: Call, timeoutMs: number): Promise<IncomingMessage> {
    const target = this.o.target();
    if (!target) return Promise.reject(this.o.missing());
    if (c.feature && !target.hello.features.includes(c.feature)) return Promise.reject(this.o.missing());
    const done = target.begin();
    const e = target.endpoint;
    const payload = c.body === undefined ? undefined : Buffer.from(JSON.stringify(c.body), "utf8");
    const headers: Record<string, string> = {
      authorization: `Bearer ${e.token}`,
      accept: "application/json",
      ...(payload ? { "content-type": "application/json", "content-length": String(payload.length) } : {}),
      ...(c.account ? { "x-turnpanel-account": c.account } : {}),
    };
    return new Promise<IncomingMessage>((resolve, reject) => {
      let settled = false;
      const fail = (err: ApiError | Error) => {
        if (settled) return;
        settled = true;
        done();
        reject(err);
      };
      const req = httpRequest(
        {
          ...(e.socketPath ? { socketPath: e.socketPath } : { host: e.host ?? "127.0.0.1", port: e.port }),
          method: c.method,
          path: c.path,
          headers,
        },
        (res) => {
          clearTimeout(timer);
          settled = true;
          res.once("close", done);
          resolve(res);
        },
      );
      const timer = setTimeout(() => {
        req.destroy();
        fail(
          new ApiError(
            "unavailable",
            "The TurnPanel add-on took too long to answer. Try again; if it keeps happening, look at Health.",
          ),
        );
      }, timeoutMs);
      const onAbort = () => {
        req.destroy();
        fail(c.signal?.reason instanceof Error ? c.signal.reason : new Error("The request was cancelled."));
      };
      if (c.signal?.aborted) return onAbort();
      c.signal?.addEventListener("abort", onAbort, { once: true });
      req.once("error", (err) => {
        clearTimeout(timer);
        fail(
          new ApiError(
            "unavailable",
            `The TurnPanel add-on isn't answering (${(err as NodeJS.ErrnoException).code ?? err.message}). It may be restarting; try again in a moment.`,
          ),
        );
      });
      req.end(payload);
    });
  }

  /** A call whose answer is JSON. */
  private async json<T>(c: Call): Promise<T> {
    const res = await this.open(c, c.timeoutMs ?? this.o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const text = await readText(res);
    if ((res.statusCode ?? 500) >= 400) throw toApiError(res.statusCode ?? 500, text);
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw new ApiError("unavailable", "The TurnPanel add-on sent an answer that isn't JSON.");
    }
  }

  /** A call whose answer is passed on as it arrives (event streams, packages). Errors are thrown, not passed on. */
  private async passthrough(c: Call): Promise<Response> {
    const res = await this.open(c, c.timeoutMs ?? STREAM_HEADERS_TIMEOUT_MS);
    const status = res.statusCode ?? 500;
    if (status >= 400) throw toApiError(status, await readText(res));
    const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
    return new Response(body, { status, headers: headersOf(res) });
  }

  // ---- hello ---------------------------------------------------------------------------------------

  async hello(): Promise<AddonHello> {
    return this.json<AddonHello>({ method: "GET", path: "/v1/hello" });
  }

  // ---- account (§4) --------------------------------------------------------------------------------

  deviceStart(input: { clientName: string }): Promise<DeviceStart> {
    return this.json({ method: "POST", path: "/v1/account/device/start", body: input, feature: "account" });
  }

  devicePoll(input: { deviceCode: string; clientName?: string }): Promise<DevicePoll> {
    return this.json({ method: "POST", path: "/v1/account/device/poll", body: input, feature: "account" });
  }

  account(token: string): Promise<AddonAccount> {
    return this.json({ method: "GET", path: "/v1/account", account: token, feature: "account" });
  }

  disconnect(token: string): Promise<{ ok: true }> {
    return this.json({
      method: "POST",
      path: "/v1/account/disconnect",
      body: {},
      account: token,
      feature: "account",
    });
  }

  /** Sign in with TurnPanel (identity.md section 3.1): asks for a request to send the browser to. */
  signInStart(
    token: string,
    input: {
      returnTo: string;
      codeChallenge: string;
      purpose: SignInPurpose;
      workspaceName: string;
      /** `turnpanel` when TurnPanel's own site started it (cloud.md section 5.2); passed on, nothing more. */
      from?: "turnpanel";
      /** For `accept_invite`, the invited email, so someone without an account makes one with it. */
      loginHint?: string;
      /** Ask which TurnPanel account to use, after one with the wrong email came back. */
      switchAccount?: boolean;
    },
  ): Promise<SignInStart> {
    return this.json({
      method: "POST",
      path: "/v1/account/signin/start",
      body: input,
      account: token,
      feature: "signin",
    });
  }

  /** Trades the code the browser came back with for the TurnPanel account that approved. */
  signInRedeem(
    token: string,
    input: { requestId: string; code: string; codeVerifier: string },
  ): Promise<SignInRedeemed> {
    return this.json({
      method: "POST",
      path: "/v1/account/signin/redeem",
      body: input,
      account: token,
      feature: "signin",
    });
  }

  setHostedLimit(token: string, monthlyLimitCents: number): Promise<{ monthlyLimitCents: number }> {
    return this.json({
      method: "PUT",
      path: "/v1/account/hosted-limit",
      body: { monthlyLimitCents },
      account: token,
      feature: "account",
    });
  }

  usage(token: string): Promise<AddonUsage> {
    return this.json({ method: "GET", path: "/v1/account/usage", account: token, feature: "account" });
  }

  // ---- hosted models (§5) --------------------------------------------------------------------------

  hostedModels(token: string): Promise<{ data: AddonHostedModel[] }> {
    return this.json({ method: "GET", path: "/v1/hosted/models", account: token, feature: "hosted" });
  }

  /** OpenAI-compatible; with `stream: true` the server-sent events are passed through as they arrive. */
  hostedChat(token: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.passthrough({
      method: "POST",
      path: "/v1/hosted/chat/completions",
      body,
      account: token,
      feature: "hosted",
      ...(signal ? { signal } : {}),
    });
  }

  hostedEmbeddings(token: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    return this.passthrough({
      method: "POST",
      path: "/v1/hosted/embeddings",
      body,
      account: token,
      feature: "hosted",
      ...(signal ? { signal } : {}),
    });
  }

  // ---- web search (§6) -----------------------------------------------------------------------------

  webSearch(token: string, input: AddonSearchRequest): Promise<AddonSearchAnswer> {
    return this.json({
      method: "POST",
      path: "/v1/web/search",
      body: input,
      account: token,
      feature: "web",
      timeoutMs: 30_000,
    });
  }

  // ---- tunnel (§7) ---------------------------------------------------------------------------------

  tunnelLicence(token: string, machineId?: string, machineName?: string): Promise<AddonTunnelLicence> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/licence",
      body: machineId ? { machineId, ...(machineName ? { machineName } : {}) } : {},
      account: token,
      feature: "tunnel",
    });
  }

  tunnelStart(input: {
    licence: string;
    forward: string;
    deviceId?: string;
    deviceName?: string;
  }): Promise<{ ok: true }> {
    return this.json({ method: "POST", path: "/v1/tunnel/start", body: input, feature: "tunnel" });
  }

  tunnelStop(): Promise<{ ok: true }> {
    return this.json({ method: "POST", path: "/v1/tunnel/stop", body: {}, feature: "tunnel" });
  }

  tunnelStatus(): Promise<AddonTunnelStatus> {
    return this.json({ method: "GET", path: "/v1/tunnel/status", feature: "tunnel", timeoutMs: 5_000 });
  }

  /** The licence's address, or null before it claims a name. */
  tunnelAddress(licence: string): Promise<{ address: AddonTunnelAddress | null }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/address",
      body: { licence },
      feature: "tunnel-address",
    });
  }

  tunnelCheckName(licence: string, name: string): Promise<AddonTunnelNameCheck> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/address/check",
      body: { licence, name },
      feature: "tunnel-address",
    });
  }

  /** Claims `name` for the licence; one that already holds a name gets that one back. */
  tunnelClaim(licence: string, name: string): Promise<{ address: AddonTunnelAddress }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/address/claim",
      body: { licence, name },
      feature: "tunnel-address",
    });
  }

  tunnelRename(licence: string, name: string): Promise<{ address: AddonTunnelAddress }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/address/rename",
      body: { licence, name },
      feature: "tunnel-address",
    });
  }

  /** The licence's own domains, and where to pay for them (a page on TurnPanel's site). */
  tunnelDomains(licence: string): Promise<{ domains: AddonTunnelDomain[]; payUrl: string }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/domains",
      body: { licence },
      feature: "tunnel-domains",
    });
  }

  tunnelAddDomain(licence: string, hostname: string): Promise<AddonTunnelDomain & { payUrl: string }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/domains/add",
      body: { licence, hostname },
      feature: "tunnel-domains",
    });
  }

  tunnelRemoveDomain(licence: string, hostname: string): Promise<{ removed: boolean }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/domains/remove",
      body: { licence, hostname },
      feature: "tunnel-domains",
    });
  }

  /**
   * Offers the licence's name to another licence (migration.md section 8.3, feature `tunnel-transfer`):
   * `toLicenceKeyHash` (SHA-256 hex of the receiving licence's key) binds it to that one; `expiresInSeconds` is 60 to
   * 3600 (900 by default). Refusals carry the broker's code in `details.reason` (`no_tunnel`, `managed_endpoint`,
   * `rate_limited`).
   */
  tunnelTransferOffer(
    licence: string,
    opts: { toLicenceKeyHash?: string; expiresInSeconds?: number } = {},
  ): Promise<AddonTunnelTransferOffer> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/transfer/offer",
      body: {
        licence,
        ...(opts.toLicenceKeyHash ? { toLicenceKeyHash: opts.toLicenceKeyHash } : {}),
        ...(opts.expiresInSeconds ? { expiresInSeconds: opts.expiresInSeconds } : {}),
      },
      feature: "tunnel-transfer",
    });
  }

  /**
   * Takes a name another licence offered, with its custom domains. `replace` releases a name this licence already
   * holds; without it that is refused (`has_name`). Other refusals in `details.reason`: `offer_expired`, `offer_used`,
   * `offer_not_found`, `wrong_licence`, `managed_endpoint`.
   */
  tunnelTransferAccept(
    licence: string,
    offer: string,
    opts: { replace?: boolean } = {},
  ): Promise<AddonTunnelTransfer> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/transfer/accept",
      body: { licence, offer, replace: opts.replace === true },
      feature: "tunnel-transfer",
    });
  }

  tunnelRelease(licence: string): Promise<{ ok: true }> {
    return this.json({
      method: "POST",
      path: "/v1/tunnel/address/release",
      body: { licence },
      feature: "tunnel-address",
    });
  }

  // ---- telemetry and support reports (§9) ---------------------------------------------------------

  /** Delivers a batch of events. `account` is sent only when account-linked telemetry is on. */
  telemetryEvents(batch: TelemetryBatch, account?: string): Promise<{ accepted: number }> {
    return this.json({
      method: "POST",
      path: "/v1/telemetry/events",
      body: batch,
      ...(account ? { account } : {}),
      feature: "telemetry",
      timeoutMs: 30_000,
    });
  }

  /** Sends a problem report exactly as Health built it. `id` is the reference shown to the person. */
  supportReport(report: unknown, account?: string): Promise<{ id: string }> {
    return this.json({
      method: "POST",
      path: "/v1/support/reports",
      body: { report },
      ...(account ? { account } : {}),
      feature: "support",
      timeoutMs: 60_000,
    });
  }

  // ---- the mail bridge (§9a) ---------------------------------------------------------------------

  /**
   * Sends one email through TurnPanel as the connected account (notifications.md section 3). The add-on forwards it
   * unchanged; a used-up allowance answers `rate_limited` (`details.resetAtUtc`) and a refusal `forbidden`
   * (`details.reason`: `not_cloud`, `suppressed`, `not_allowed`).
   */
  mailSend(token: string, message: MailSendRequest): Promise<{ id: string }> {
    return this.json({
      method: "POST",
      path: "/v1/mail/send",
      body: message,
      account: token,
      feature: "mail",
      timeoutMs: 30_000,
    });
  }

  // ---- marketplace (§8) ----------------------------------------------------------------------------

  /** `GET /v1/marketplace/<path>`: the marketplace's read API, passed through. `path` has no leading slash. */
  marketplace(path: string, signal?: AbortSignal): Promise<Response> {
    return this.passthrough({
      method: "GET",
      path: `/v1/marketplace/${path.replace(/^\/+/, "")}`,
      feature: "marketplace",
      timeoutMs: 30_000,
      ...(signal ? { signal } : {}),
    });
  }
}

/** Checks a hello answer: the protocol this core speaks, and only features it knows. */
export function checkHello(hello: Partial<AddonHello>): AddonHello {
  if (hello.protocol !== ADDON_PROTOCOL) {
    throw new ApiError(
      "unavailable",
      `The TurnPanel add-on speaks protocol ${String(hello.protocol)}, and this TurnPanel speaks ${ADDON_PROTOCOL}. Update TurnPanel or the add-on.`,
    );
  }
  const known: readonly string[] = ADDON_FEATURES;
  return {
    name: typeof hello.name === "string" ? hello.name : "turnpanel-addon",
    version: typeof hello.version === "string" ? hello.version : "unknown",
    protocol: ADDON_PROTOCOL,
    features: (Array.isArray(hello.features) ? hello.features : []).filter((f): f is AddonFeature =>
      known.includes(f),
    ),
  };
}
