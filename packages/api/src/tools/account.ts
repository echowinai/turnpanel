import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/** The optional TurnPanel account connection (config-and-air-gap.md §4), reached through the TurnPanel add-on (addon.md). */

/**
 * What every feature that needs the TurnPanel add-on says when this build or node has none (addon.md §9). The
 * matching reason code is `addon_missing`.
 */
export const ADDON_MISSING = "This needs the TurnPanel add-on, which comes with TurnPanel's official builds.";

export const ACCOUNT_FEATURES = ["hostedModels", "webSearch", "tunnel", "telemetryLink"] as const;
export type AccountFeatureName = (typeof ACCOUNT_FEATURES)[number];

export const accountFeature = z.object({
  available: z.boolean(),
  /** Why not, as a short code: `pro_required`, `not_configured`, `limit_reached`, `not_connected`, `air_gap`, `unreachable`, `addon_missing`. */
  reason: z.string().optional(),
  /** Account-service URL for buying the optional remote-access add-on. */
  purchaseUrl: z.url().optional(),
});
export type AccountFeature = z.infer<typeof accountFeature>;

export const accountInfo = z.object({
  connected: z.boolean(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  connectedAt: z.string().nullable(),
  /** When the readout was last refreshed from the TurnPanel account service. */
  checkedAt: z.string().nullable(),
  /** True when the last refresh failed and the features come from an earlier readout (kept for 24 hours). */
  stale: z.boolean(),
  /** Whether the TurnPanel add-on, which the connection goes through, is here (addon.md §9). */
  addon: z.object({ available: z.boolean(), reason: z.string().nullable() }),
  features: z.object({
    hostedModels: accountFeature,
    webSearch: accountFeature,
    tunnel: accountFeature,
    telemetryLink: accountFeature,
  }),
  /**
   * True when the server's configuration gives the account's token (`account_device_token_file`): connected for as
   * long as that file holds one, and Connect and Disconnect are refused (config-and-air-gap.md section 4).
   */
  managed: z.boolean().optional(),
});
export type AccountInfo = z.infer<typeof accountInfo>;

export const accountGet = defineTool({
  name: "account.get",
  annotations: { readOnlyHint: true },
  description:
    "Show whether this organization is connected to a TurnPanel account, and which account features (hosted models, web search, the tunnel) it unlocks. Pass refresh to read them from the TurnPanel account service now.",
  input: z.object({ refresh: z.boolean().default(false) }),
  output: accountInfo,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const accountConnect = defineTool({
  name: "account.connect",
  description:
    "Connect this organization to a TurnPanel account with the device flow. `start` returns a code and an address to open in a browser; call `poll` with the attempt id until it says connected, denied or expired.",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("start") }),
    z.object({ action: z.literal("poll"), attemptId: z.string().min(1) }),
  ]),
  output: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("pending"),
      attemptId: z.string(),
      userCode: z.string(),
      verificationUri: z.string(),
      verificationUriComplete: z.string().optional(),
      expiresAt: z.string(),
      /** Seconds to wait between polls. */
      interval: z.number().int(),
    }),
    z.object({ status: z.literal("connected"), account: accountInfo }),
    z.object({ status: z.literal("denied") }),
    z.object({ status: z.literal("expired") }),
  ]),
  access: "workspace_admin",
  director: "never",
  sink: true,
  needsOutside: true,
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const accountDisconnect = defineTool({
  name: "account.disconnect",
  description:
    "Disconnect this organization from its TurnPanel account. Hosted models, web search and the tunnel stop at once and the device token is deleted.",
  input: z.object({}),
  output: z.object({ ok: z.literal(true) }),
  access: "workspace_admin",
  director: "confirm",
  exposure: exposedTo("session"),
  scope: "workspace",
});
