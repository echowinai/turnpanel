import { ApiError, accountTools } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import type { AddonHostedModel } from "../addon/protocol.js";

/** What the account connection module reports (config-and-air-gap.md §4). Its state is cached for 24 hours there. */
export interface AccountConnection {
  /** `features.hostedModels` of the last readout, or `{ available: false, reason: "not_connected" }`. */
  hostedModels(): Promise<{ available: boolean; reason?: string }>;
  /** The account token (a workspace secret), for broker-only use. */
  deviceToken(): Promise<string | undefined>;
}

export interface HostedModelInfo {
  id: string;
  name: string;
  contextLength?: number;
  capabilities: { vision: boolean; tools: boolean; reasoning: boolean };
}

export interface HostedOptions {
  account: AccountConnection;
  /** The add-on, which forwards to TurnPanel's hosted-models service (addon.md §5). */
  addon: AddonClient;
  config: () => ServerConfig;
  /** Whether workspace admins have let this space use hosted models (models.md §6). */
  allowedForSpace(spaceId: string): boolean;
  cacheMs?: number;
  clock?: () => number;
}

function capabilitiesOf(m: AddonHostedModel): HostedModelInfo["capabilities"] {
  const c = m.capabilities;
  const has = (k: string) => (Array.isArray(c) ? c.includes(k) : c?.[k] === true);
  return { vision: has("vision"), tools: has("tools"), reasoning: has("reasoning") };
}

/** TurnPanel-hosted models: the node hands requests to the add-on with the workspace's account token. */
export class HostedModels {
  private cache: { at: number; items: HostedModelInfo[] } | undefined;

  constructor(private readonly o: HostedOptions) {}

  private now() {
    return (this.o.clock ?? Date.now)();
  }

  /** Whether hosted models can be used at all, and if not why, in a short code. */
  async status(): Promise<{ available: boolean; reason?: string }> {
    if (this.o.config().values.airGap) return { available: false, reason: "air_gap" };
    if (this.o.addon.presence() === "absent") return { available: false, reason: "addon_missing" };
    const s = await this.o.account.hostedModels();
    return s.available ? { available: true } : { available: false, reason: s.reason ?? "not_connected" };
  }

  async mayUse(spaceId: string | undefined): Promise<{ ok: true } | { ok: false; message: string }> {
    const s = await this.status();
    if (!s.available) {
      return {
        ok: false,
        message:
          s.reason === "addon_missing"
            ? accountTools.ADDON_MISSING
            : `TurnPanel-hosted models aren't available: ${reasonText(s.reason)}.`,
      };
    }
    if (!spaceId || !this.o.allowedForSpace(spaceId)) {
      return {
        ok: false,
        message:
          "An organization admin hasn't let this space use TurnPanel-hosted models. Ask one to allow it in Settings, TurnPanel account.",
      };
    }
    return { ok: true };
  }

  async list(): Promise<HostedModelInfo[]> {
    if (this.cache && this.now() - this.cache.at < (this.o.cacheMs ?? 5 * 60_000)) return this.cache.items;
    const token = await this.o.account.deviceToken();
    if (!token || this.o.config().values.airGap) return [];
    const body = await this.o.addon.hostedModels(token);
    const items = (body.data ?? []).flatMap((m): HostedModelInfo[] =>
      typeof m.id === "string"
        ? [
            {
              id: m.id,
              name: typeof m.name === "string" ? m.name : m.id,
              contextLength: typeof m.contextLength === "number" ? m.contextLength : undefined,
              capabilities: capabilitiesOf(m),
            },
          ]
        : [],
    );
    this.cache = { at: this.now(), items };
    return items;
  }

  /** Sends one OpenAI-compatible request through the add-on with the workspace's token. Broker-only. */
  async forward(
    path: "/v1/chat/completions" | "/v1/embeddings",
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Response> {
    if (this.o.config().values.airGap)
      throw new ApiError(
        "unavailable_in_air_gap",
        "TurnPanel-hosted models need the internet, and this organization is air-gapped.",
      );
    const token = await this.o.account.deviceToken();
    if (!token)
      throw new ApiError(
        "unavailable",
        "This organization isn't connected to a TurnPanel account. Connect it in Settings, Account.",
      );
    return path === "/v1/chat/completions"
      ? this.o.addon.hostedChat(token, body, signal)
      : this.o.addon.hostedEmbeddings(token, body, signal);
  }
}

function reasonText(reason: string | undefined): string {
  switch (reason) {
    case "pro_required":
      return "they need a Pro plan";
    case "not_configured":
      return "the account hasn't set them up";
    case "limit_reached":
      return "this month's spend limit is reached";
    case "air_gap":
      return "this organization is air-gapped";
    case "unreachable":
      return "TurnPanel can't be reached and the last readout is too old";
    case "reconnect_needed":
      return "the account needs connecting again";
    default:
      return "this organization isn't connected to a TurnPanel account";
  }
}
