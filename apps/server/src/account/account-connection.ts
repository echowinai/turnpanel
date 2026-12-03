import { ApiError, accountTools, newId } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import type { AddonAccount, AddonUsage } from "../addon/protocol.js";
import { type ManagedSecret, managedSecret } from "../secrets/managed-secrets.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";
import type { WebSearchReadout } from "../web/search.js";

type AccountInfo = accountTools.AccountInfo;
type AccountFeature = accountTools.AccountFeature;
type FeatureName = accountTools.AccountFeatureName;

/** The workspace secret that holds the account token. Broker-only: it never enters a space. */
export const ACCOUNT_TOKEN_SECRET = "account.device_token";

/** Who "connected" an account the deployment gives as a file (`account_device_token_file`). */
const BY_CONFIG = "config";

const MANAGED =
  "This organization's TurnPanel account is set by the server's configuration (account_device_token_file), so it can't be connected or disconnected here. Change it there.";

const REFRESH_MS = 10 * 60_000;
const KEEP_MS = 24 * 3600_000;

export interface AccountConnectionDeps {
  cluster: Database;
  workspaceSecrets: WorkspaceSecrets;
  config: () => ServerConfig;
  /** Every call to TurnPanel's account service goes through the add-on (addon.md §4). */
  addon: AddonClient;
  clock?: () => Date;
  /** How often connected workspaces refresh the readout. */
  refreshMs?: number;
  /** Reads the token file the configuration names (tests). */
  readFile?: (path: string) => string;
}

/** What the TurnPanel account service says about one feature. Extra fields (an allowance) are kept as given. */
type RawFeature = { available?: boolean; reason?: string } & Record<string, unknown>;
type RawFeatures = Partial<Record<FeatureName, RawFeature>>;

interface Row {
  id: string;
  account_email: string;
  plan: string | null;
  features: string;
  token_secret_id: string | null;
  connected_by: string;
  connected_at: string;
  checked_at: string | null;
  links: string | null;
  account_user_id: string | null;
}

/** Pages on TurnPanel's website for people to open, from the readout (addon.md section 4); null when it gives none. */
export interface AccountPages {
  account: string | null;
  computer: string | null;
  /** The TurnPanel account's id: the computer's page is for the person linked to it. */
  accountUserId: string | null;
}

/** The readout's `links` (add-on 0.2.1 on) as stored, or null when it has none. */
function linksOf(body: {
  links?: { account?: string | null; computer?: string | null } | null;
}): string | null {
  if (!body.links?.account) return null;
  return JSON.stringify({ account: body.links.account, computer: body.links.computer ?? null });
}

interface Attempt {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresAt: number;
  interval: number;
  by: string;
}

/**
 * The optional TurnPanel account connection (config-and-air-gap.md §4): the device flow, the readout of what the
 * account unlocks, and the token for the features that use it. The calls themselves are the add-on's
 * (addon.md §4); this module keeps the rules: the token is a workspace secret, the readout refreshes every 10
 * minutes and is kept for 24 hours when it can't be read, and disconnecting deletes the token.
 *
 * A deployment can give the token as a file instead (`account_device_token_file`, decided 2026-11-11 for TurnPanel
 * Cloud): the organization is then connected for as long as the file holds a token, the readout and its refresh
 * work as after the device flow, and Connect and Disconnect are refused. That connection's readout is kept in
 * memory, not in the directory, since the file and not an admin decides it; a restart reads it again at once.
 */
export class AccountConnection {
  private readonly attempts = new Map<string, Attempt>();
  private timer: NodeJS.Timeout | undefined;
  private lastFailed = false;
  private connectedHook: ((c: { by: string; userId: string | undefined; email: string }) => void) | undefined;
  /** The connection the configuration's token file makes, once it has been asked for. */
  private managedRow: Row | undefined;

  constructor(private readonly d: AccountConnectionDeps) {}

  /**
   * Called after an admin connects an account, with the account's id from the readout. Sign in with TurnPanel uses
   * it to link the connecting admin (identity.md section 3.1). A hook that throws never fails the connection.
   */
  useConnectedHook(hook: (c: { by: string; userId: string | undefined; email: string }) => void): void {
    this.connectedHook = hook;
  }

  private now(): Date {
    return (this.d.clock ?? (() => new Date()))();
  }

  private managedToken(): ManagedSecret | undefined {
    return managedSecret(this.d.config(), ACCOUNT_TOKEN_SECRET, this.d.readFile);
  }

  /** Whether the server's configuration gives the token (`account_device_token_file`). */
  get managed(): boolean {
    return this.managedToken() !== undefined;
  }

  private row(): Row | undefined {
    const managed = this.managedToken();
    if (!managed) return this.d.cluster.get<Row>("select * from account_connection limit 1");
    // A token file that isn't there yet (or is empty) is an organization not connected yet, not an error.
    if (!managed.value) return undefined;
    this.managedRow ??= {
      id: "account_config",
      account_email: "",
      plan: null,
      features: "{}",
      token_secret_id: null,
      connected_by: BY_CONFIG,
      connected_at: this.now().toISOString(),
      checked_at: null,
      links: null,
      account_user_id: null,
    };
    return this.managedRow;
  }

  start(): void {
    if (this.timer) return;
    const tick = () => void this.refresh().catch(() => undefined);
    this.timer = setInterval(tick, this.d.refreshMs ?? REFRESH_MS);
    this.timer.unref();
    tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private airGapped(): boolean {
    return this.d.config().values.airGap === true;
  }

  /** The add-on isn't part of this build or node at all (not merely restarting). */
  private addonAbsent(): boolean {
    return this.d.addon.presence() === "absent";
  }

  // ---- readout --------------------------------------------------------------------------------------

  private rawFeatures(row: Row): RawFeatures {
    return JSON.parse(row.features) as RawFeatures;
  }

  /** Why every feature is off right now, or undefined when the cached readout should be used. */
  private offReason(row: Row | undefined): string | undefined {
    if (this.airGapped()) return "air_gap";
    if (this.addonAbsent()) return "addon_missing";
    if (!row) return "not_connected";
    const checked = row.checked_at ? Date.parse(row.checked_at) : 0;
    return this.now().getTime() - checked > KEEP_MS ? "unreachable" : undefined;
  }

  private feature(name: FeatureName): RawFeature & { available: boolean } {
    const row = this.row();
    const off = this.offReason(row);
    if (off || !row) return { available: false, reason: off ?? "not_connected" };
    const f = this.rawFeatures(row)[name];
    return { ...f, available: f?.available === true, ...(f?.reason ? { reason: f.reason } : {}) };
  }

  get info(): AccountInfo {
    const row = this.row();
    const off = this.offReason(row);
    const names: FeatureName[] = ["hostedModels", "webSearch", "tunnel", "telemetryLink"];
    const features = Object.fromEntries(
      names.map((n) => {
        const f = this.feature(n);
        const out: AccountFeature = {
          available: f.available,
          ...(f.reason ? { reason: f.reason } : {}),
          ...(typeof f.purchaseUrl === "string" && /^https:\/\//.test(f.purchaseUrl)
            ? { purchaseUrl: f.purchaseUrl }
            : {}),
        };
        return [n, out];
      }),
    ) as AccountInfo["features"];
    const absent = !this.airGapped() && this.addonAbsent();
    return {
      connected: Boolean(row),
      // A managed connection has no email until its first readout.
      email: row?.account_email || null,
      plan: row?.plan ?? null,
      connectedAt: row?.connected_at ?? null,
      checkedAt: row?.checked_at ?? null,
      stale: Boolean(row) && !off && this.lastFailed,
      addon: { available: !absent, reason: absent ? accountTools.ADDON_MISSING : null },
      features,
      managed: this.managed,
    };
  }

  /** The readout's pages on TurnPanel's website, for the avatar menu (screens.md section 1). Nulls when not connected. */
  get pages(): AccountPages {
    const row = this.row();
    const links = row?.links ? (JSON.parse(row.links) as { account?: unknown; computer?: unknown }) : {};
    const page = (v: unknown) => (typeof v === "string" && /^https?:\/\//.test(v) ? v : null);
    return {
      account: page(links.account),
      computer: page(links.computer),
      accountUserId: row?.account_user_id ?? null,
    };
  }

  /** For models.md §6: the hosted-model readout. */
  async hostedModels(): Promise<{ available: boolean; reason?: string }> {
    const f = this.feature("hostedModels");
    return { available: f.available, ...(f.reason ? { reason: f.reason } : {}) };
  }

  /** For web.md §2: the web search readout, in the shape the search module reads. */
  webSearch(): WebSearchReadout {
    const f = this.feature("webSearch");
    if (!f.available) return { available: false, reason: f.reason ?? "not_connected" };
    const allowance = f.allowance as
      | { usedPct: number; resetAtUtc: string; limited: boolean; tier: string }
      | undefined;
    return { available: true, ...(allowance ? { allowance } : {}) };
  }

  /** The token, from the configuration's file when it names one (managed-secrets.ts), else the stored secret. */
  async deviceToken(): Promise<string | undefined> {
    const managed = this.managedToken();
    if (managed) return managed.value;
    if (!this.row()) return undefined;
    return this.d.workspaceSecrets.reveal(ACCOUNT_TOKEN_SECRET);
  }

  /** Reads the account through the add-on now. Failures keep the last readout (for 24 hours) and mark it stale. */
  async refresh(): Promise<AccountInfo> {
    const row = this.row();
    const token = await this.deviceToken();
    if (!row || !token || this.airGapped() || !this.d.addon.has("account")) {
      // An add-on that should be here but isn't answering counts as a failed refresh.
      if (row && token && !this.airGapped() && this.d.addon.presence() === "down") this.lastFailed = true;
      return this.info;
    }
    try {
      const body = await this.d.addon.account(token);
      this.save(row, {
        email: body.email ?? row.account_email,
        plan: body.plan ?? null,
        features: (body.features ?? {}) as RawFeatures,
        links: linksOf(body),
        accountUserId: body.userId ?? null,
      });
      this.lastFailed = false;
    } catch (err) {
      if (err instanceof ApiError && err.details?.addonCode === "account_required") {
        this.save(row, {
          email: row.account_email,
          plan: row.plan,
          features: this.reconnectNeeded(),
          links: row.links,
          accountUserId: row.account_user_id,
        });
        this.lastFailed = false;
      } else {
        this.lastFailed = true;
      }
    }
    return this.info;
  }

  private reconnectNeeded(): RawFeatures {
    const off = { available: false, reason: "reconnect_needed" };
    return { hostedModels: off, webSearch: off, tunnel: off, telemetryLink: off };
  }

  private save(
    row: Row,
    v: {
      email: string;
      plan: string | null;
      features: RawFeatures;
      links: string | null;
      accountUserId: string | null;
    },
  ): void {
    if (row === this.managedRow) {
      Object.assign(row, {
        account_email: v.email,
        plan: v.plan,
        features: JSON.stringify(v.features),
        checked_at: this.now().toISOString(),
        links: v.links,
        account_user_id: v.accountUserId,
      });
      return;
    }
    this.d.cluster.run(
      "update account_connection set account_email = ?, plan = ?, features = ?, checked_at = ?, links = ?, account_user_id = ? where id = ?",
      [
        v.email,
        v.plan,
        JSON.stringify(v.features),
        this.now().toISOString(),
        v.links,
        v.accountUserId,
        row.id,
      ],
    );
  }

  /** The calls below need the add-on; this says why when it can't be used. */
  private ready(): void {
    if (this.airGapped()) {
      throw new ApiError(
        "unavailable_in_air_gap",
        "Connecting a TurnPanel account needs the internet, and this organization is air-gapped.",
      );
    }
    if (!this.d.addon.has("account")) throw this.d.addon.missing();
  }

  private async token(): Promise<string> {
    this.ready();
    const token = await this.deviceToken();
    if (!token)
      throw new ApiError(
        "conflict",
        "This organization isn't connected to a TurnPanel account. Connect it first.",
      );
    return token;
  }

  // ---- connecting (the device flow) -------------------------------------------------------------------

  /** The name TurnPanel's account service shows for this workspace's device link: the workspace's own name. */
  private clientName(): string {
    return (
      this.d.cluster.get<{ name: string }>("select name from workspace limit 1")?.name ??
      "TurnPanel organization"
    );
  }

  async startConnect(by: string): Promise<ReturnType<typeof pending>> {
    if (this.managed) throw new ApiError("conflict", MANAGED);
    this.ready();
    const b = await this.d.addon.deviceStart({ clientName: this.clientName() });
    if (typeof b.deviceCode !== "string" || typeof b.userCode !== "string") {
      throw new ApiError("unavailable", "The TurnPanel add-on didn't start the sign-in. Try again later.");
    }
    const attempt: Attempt = {
      deviceCode: b.deviceCode,
      userCode: b.userCode,
      verificationUri: String(b.verificationUri ?? ""),
      ...(typeof b.verificationUriComplete === "string"
        ? { verificationUriComplete: b.verificationUriComplete }
        : {}),
      expiresAt: this.now().getTime() + Number(b.expiresInSeconds ?? 600) * 1000,
      interval: Number(b.intervalSeconds ?? 5),
      by,
    };
    const attemptId = newId("request");
    this.attempts.set(attemptId, attempt);
    return pending(attemptId, attempt);
  }

  async pollConnect(
    attemptId: string,
    by: string,
  ): Promise<
    | ReturnType<typeof pending>
    | { status: "connected"; account: AccountInfo }
    | { status: "denied" }
    | { status: "expired" }
  > {
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.by !== by) {
      throw new ApiError("not_found", "There is no sign-in in progress with that id. Start again.");
    }
    if (this.now().getTime() > attempt.expiresAt) {
      this.attempts.delete(attemptId);
      return { status: "expired" };
    }
    this.ready();
    const b = await this.d.addon.devicePoll({
      deviceCode: attempt.deviceCode,
      clientName: this.clientName(),
    });
    switch (b.status) {
      case "connected":
        this.attempts.delete(attemptId);
        await this.store(b.token, by);
        return { status: "connected", account: this.info };
      case "denied":
        this.attempts.delete(attemptId);
        return { status: "denied" };
      case "expired":
        this.attempts.delete(attemptId);
        return { status: "expired" };
      case "slow_down":
        attempt.interval += 5;
        return pending(attemptId, attempt);
      default:
        return pending(attemptId, attempt);
    }
  }

  private async store(token: string, by: string): Promise<void> {
    if (this.managed) throw new ApiError("conflict", MANAGED);
    let body: AddonAccount;
    try {
      body = await this.d.addon.account(token);
    } catch (err) {
      throw new ApiError(
        "unavailable",
        `Signed in, but the account couldn't be read: ${(err as Error).message} Try again.`,
      );
    }
    const secret = this.d.workspaceSecrets.put({ name: ACCOUNT_TOKEN_SECRET, value: token, by });
    const now = this.now().toISOString();
    this.d.cluster.transaction(() => {
      this.d.cluster.run("delete from account_connection");
      this.d.cluster.run(
        `insert into account_connection (id, account_email, plan, features, token_secret_id, connected_by, connected_at, checked_at, links, account_user_id)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId("account"),
          body.email ?? "unknown",
          body.plan ?? null,
          JSON.stringify(body.features ?? {}),
          secret.id,
          by,
          now,
          now,
          linksOf(body),
          body.userId ?? null,
        ],
      );
    });
    this.lastFailed = false;
    try {
      this.connectedHook?.({ by, userId: body.userId, email: body.email ?? "unknown" });
    } catch {
      // Linking is a convenience; the connection stands.
    }
  }

  // ---- hosted-model spending (models.md §6) ---------------------------------------------------------

  /** Sets the account's monthly hosted-model spend limit, in cents. */
  async setHostedLimit(monthlyLimitCents: number): Promise<{ monthlyLimitCents: number }> {
    return this.d.addon.setHostedLimit(await this.token(), monthlyLimitCents);
  }

  /** This month's hosted-model spending, as the account service reports it. */
  async usage(): Promise<AddonUsage> {
    return this.d.addon.usage(await this.token());
  }

  /**
   * Stops every feature at once and deletes the token (config-and-air-gap.md §4). The add-on is asked to revoke
   * the token at TurnPanel first; when it can't be reached the token is deleted here all the same.
   */
  async disconnect(): Promise<void> {
    // The deployment would only connect it again at the next read of the file.
    if (this.managed) throw new ApiError("conflict", MANAGED);
    const token = await this.deviceToken();
    if (token && !this.airGapped() && this.d.addon.has("account")) {
      await this.d.addon.disconnect(token).catch(() => undefined);
    }
    this.d.cluster.run("delete from account_connection");
    this.d.workspaceSecrets.delete(ACCOUNT_TOKEN_SECRET);
    this.attempts.clear();
    this.lastFailed = false;
  }
}

function pending(attemptId: string, a: Attempt) {
  return {
    status: "pending" as const,
    attemptId,
    userCode: a.userCode,
    verificationUri: a.verificationUri,
    ...(a.verificationUriComplete ? { verificationUriComplete: a.verificationUriComplete } : {}),
    expiresAt: new Date(a.expiresAt).toISOString(),
    interval: a.interval,
  };
}
