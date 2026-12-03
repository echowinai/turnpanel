/**
 * The shapes of the TurnPanel add-on's local protocol (addon.md §3 to §8). Core and the add-on build against
 * that document; these types are core's reading of it.
 */

export const ADDON_PROTOCOL = 1;

export const ADDON_FEATURES = [
  "account",
  "signin",
  "hosted",
  "web",
  "tunnel",
  // Add-on 0.2.2: /v1/tunnel/address* (check, claim, rename and release the licence's name).
  "tunnel-address",
  // Add-on 0.2.2: /v1/tunnel/domains* (the licence's own domains, paid for on TurnPanel's site).
  "tunnel-domains",
  // Add-on 0.2.3: /v1/tunnel/transfer/{offer,accept} (moving the licence's name to another licence, migration.md 8.3).
  "tunnel-transfer",
  "tunnel-machines",
  "marketplace",
  "telemetry",
  "support",
  "mail",
  "mail-html",
  // The mail bridge sends `kind: "password_reset"` (Forgot password, identity.md section 6).
  "mail-password-reset",
  // The mail bridge sends `kind: "sign_in_code"`, sign-in and email confirmation codes (identity.md section 3.2).
  "mail-sign-in-code",
] as const;
export type AddonFeature = (typeof ADDON_FEATURES)[number];

export interface AddonHello {
  name: string;
  version: string;
  protocol: number;
  features: AddonFeature[];
}

/** Error codes the add-on answers with: api.md's, plus two of its own (addon.md §3). */
export type AddonErrorCode =
  | "unavailable"
  | "invalid_input"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "conflict"
  | "account_required"
  | "plan_required";

export interface AddonErrorBody {
  code: AddonErrorCode | string;
  message: string;
  details?: Record<string, unknown>;
}

// ---- account (§4) ----------------------------------------------------------------------------------

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  intervalSeconds: number;
  expiresInSeconds: number;
}

export type DevicePoll =
  | { status: "pending" | "slow_down" | "denied" | "expired" }
  | { status: "connected"; token: string };

/** One feature of the readout: `available`, a `reason` when not, and whatever else the service sends. */
export type AddonAccountFeature = { available: boolean; reason?: string } & Record<string, unknown>;

export interface AddonAccount {
  /** The TurnPanel account's id, which Sign in with TurnPanel links to (identity.md section 3.1). */
  userId?: string;
  email: string;
  plan: string | null;
  features: Partial<Record<"hostedModels" | "webSearch" | "tunnel" | "telemetryLink", AddonAccountFeature>>;
  /** Pages on TurnPanel's website for people to open (add-on 0.2.1 on): the account's, and a Cloud computer's or null. */
  links?: { account: string | null; computer: string | null };
}

export interface SignInStart {
  requestId: string;
  authorizeUrl: string;
  expiresInSeconds: number;
}

/** Why Sign in with TurnPanel was started (identity.md section 3.1). */
export type SignInPurpose = "signin" | "link" | "accept_invite";

export interface SignInRedeemed {
  userId: string;
  email: string;
  name: string;
}

export interface AddonUsage {
  period: string;
  spentCents: number;
  limitCents: number | null;
  byModel: { model: string; spentCents: number; promptTokens?: number; completionTokens?: number }[];
}

// ---- hosted models (§5) ----------------------------------------------------------------------------

export interface AddonHostedModel {
  id: string;
  name: string;
  contextLength?: number;
  /** `{ vision, tools, reasoning }`, or a list of those words. */
  capabilities?: Record<string, boolean> | string[];
  pricing?: Record<string, unknown>;
}

// ---- web search (§6) -------------------------------------------------------------------------------

export interface AddonSearchRequest {
  query: string;
  maxResults: number;
  freshness?: "day" | "week" | "month";
  site?: string;
}

export interface AddonSearchAnswer {
  results: { title: string; url: string; snippet: string; published?: string }[];
  answer?: string;
}

// ---- telemetry and support reports (§9) ------------------------------------------------------------

/** One product event: a name, when it happened (ISO time) and counts or short labels. Never content. */
export interface TelemetryWireEvent {
  name: string;
  at: string;
  props: Record<string, unknown>;
}

/** A batch of at most 500 events, in the shape the add-on delivers and a deployment's own collector receives. */
export interface TelemetryBatch {
  installId: string;
  build: { version: string; edition: string; os: string; arch: string };
  events: TelemetryWireEvent[];
}

export const TELEMETRY_BATCH_MAX = 500;

// ---- the mail bridge (§9a) -----------------------------------------------------------------------

/** What a mail sent through TurnPanel is: anything else is refused as `not_allowed`. */
export type MailKind = "invitation" | "notification" | "test" | "password_reset" | "sign_in_code";

export interface MailSendRequest {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  kind: MailKind;
  replyTo?: string;
}

// ---- tunnel (§7) -----------------------------------------------------------------------------------

export interface AddonTunnelLicence {
  licence: string;
  /** The licence's address, or null before it claims a name. */
  hostname: string | null;
}

/** The licence's name and the address it makes. */
export interface AddonTunnelAddress {
  name: string;
  hostname: string;
}

/**
 * A one-time offer of the licence's name to another licence (migration.md section 8.2): give `offer` to the receiving
 * machine, which accepts it with its own licence before `expiresAt` (Unix ms).
 */
export interface AddonTunnelTransferOffer {
  offer: string;
  expiresAt: number;
}

/** What an accepted offer moved: the name, now the accepting licence's, and every custom domain on it. */
export interface AddonTunnelTransfer {
  endpoint: { subdomain: string; hostname: string };
  domains: string[];
}

/** A custom domain as the tunnel service holds it. */
export interface AddonTunnelDomain {
  hostname: string;
  /** What it must be CNAMEd to: the licence's address, or null before it has one. */
  target: string | null;
  paid: boolean;
  state: "awaiting_payment" | "pending" | "active" | "failed";
  /** The records to set at the domain's DNS provider. */
  records: { type: string; name: string; value: string }[];
  error: string | null;
  createdAt: number;
}

export interface AddonTunnelNameCheck {
  name: string;
  hostname: string | null;
  available: boolean;
  /** Why not, in plain words. */
  reason?: string;
}

export interface AddonTunnelStatus {
  state: "off" | "connecting" | "connected" | "error";
  address?: string;
  lastError?: string;
  since: string;
}
