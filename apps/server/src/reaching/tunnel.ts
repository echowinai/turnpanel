import { ApiError, type AuditRecordInput, accountTools, type settingsTools } from "@turnpanel/api";
import type { ServerConfig } from "@turnpanel/config";
import type { AddonClient } from "../addon/client.js";
import type { AddonTunnelDomain, AddonTunnelStatus } from "../addon/protocol.js";
import { managedSecret } from "../secrets/managed-secrets.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";

/**
 * The tunnel (reaching.md section 4). The TurnPanel add-on runs it (addon.md §7): this module gets the licence
 * through it, keeps the licence as a workspace secret, asks the add-on to start the tunnel only on the front
 * door (and to stop it everywhere else), and polls its status to audit connects and disconnects.
 *
 * A deployment can decide both instead (decided 2026-11-11, for TurnPanel Cloud): `tunnel = true` or `false` turns
 * it on or off with the switch read-only, and `tunnel_licence_file` gives the licence, read through
 * managed-secrets.ts, so no licence is fetched and none is stored. Turned on by the configuration without a licence
 * file, the licence is fetched from the account as `tunnel.enable` would, when the tunnel first starts.
 *
 * The address uses the optional remote-access account entitlement: the licence holds one name under the tunnel's domain,
 * which an
 * admin claims, renames or releases here through the add-on (`tunnel.claim`, `tunnel.rename`, `tunnel.release`). A
 * Cloud computer's name is the control plane's, so those are refused when the deployment gives the licence.
 */

export type TunnelStatus = settingsTools.TunnelStatus;

export interface TunnelDeps {
  config: ServerConfig;
  cluster: Database;
  secrets: WorkspaceSecrets;
  audit: { record(input: AuditRecordInput): unknown };
  addon: AddonClient;
  account: {
    deviceToken(): Promise<string | undefined>;
    readonly info: { features: { tunnel?: { available: boolean; reason?: string } } };
  };
  /** This node is the current front door (cluster.md): the tunnel runs here and only here. */
  isFrontDoor(): boolean;
  allowsCustomDomains?(): boolean;
  /** Where the proxy listener is: a Unix socket path, or host:port. */
  proxyListener(): string | undefined;
  /**
   * The current front door's identity for relay diagnostics (addon.md section 7). Licence issuance uses the stable
   * workspace id so failover keeps the address while independent installations have separate addresses.
   */
  device?(): { id: string; name: string };
  pollMs?: number;
  /** Reads the licence file the configuration names (tests). */
  readFile?: (path: string) => string;
  /** The organization's name, for a suggested address name. */
  organizationName?(): string;
}

interface Stored {
  enabled: boolean;
  hostname: string | null;
  /** The organization's own domains the tunnel serves now (paid for and active), as last read from the add-on. */
  domains: string[];
}

/** How often the active custom domains are read again while the tunnel runs. */
const DOMAINS_EVERY_MS = 60_000;

const LICENCE_SECRET = "tunnel.licence";

/** A name to offer from the organization's name: lowercase letters, digits and hyphens, 3 to 30 of them. */
export function suggestName(from: string): string | null {
  const name = from
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/'s\b/g, "s")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30)
    .replace(/-+$/, "");
  return name.length >= 3 ? name : null;
}

/** The proxy listener as the add-on's `forward` names it: `unix:<path>` or `tcp:<host>:<port>`. */
export function forwardOf(listener: string): string {
  return /^[^/\\]+:\d+$/.test(listener) ? `tcp:${listener}` : `unix:${listener}`;
}

export class TunnelManager {
  private timer: NodeJS.Timeout | undefined;
  /** We asked this node's add-on to run the tunnel. */
  private started = false;
  private starting = false;
  private connected = false;
  private address: string | null = null;
  private lastError: string | null = null;

  constructor(private readonly d: TunnelDeps) {}

  private stored(): Stored {
    const row = this.d.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    let json: { tunnel?: Partial<Stored> } = {};
    try {
      json = row ? JSON.parse(row.settings) : {};
    } catch {
      json = {};
    }
    const t = json.tunnel ?? {};
    return {
      enabled: t.enabled === true,
      hostname: typeof t.hostname === "string" ? t.hostname : null,
      domains: Array.isArray(t.domains) ? t.domains.filter((d): d is string => typeof d === "string") : [],
    };
  }

  private save(change: Partial<Stored>): void {
    const row = this.d.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    let json: Record<string, unknown> = {};
    try {
      json = row ? JSON.parse(row.settings) : {};
    } catch {
      json = {};
    }
    const { enabled, hostname, domains } = { ...this.stored(), ...change };
    json.tunnel = { enabled, hostname, domains };
    this.d.cluster.run("update workspace set settings = ?", [JSON.stringify(json)]);
  }

  private airGapped(): boolean {
    return this.d.config.values.airGap === true;
  }

  /** The configuration turns the tunnel on or off (`tunnel`). */
  private switchManaged(): boolean {
    return this.d.config.sources.tunnel !== "default" && typeof this.d.config.values.tunnel === "boolean";
  }

  private enabled(): boolean {
    return this.switchManaged() ? this.d.config.values.tunnel === true : this.stored().enabled;
  }

  /** The licence file the configuration names (`tunnel_licence_file`), when it names one. */
  private licenceFile(): { value: string | undefined } | undefined {
    return managedSecret(this.d.config, LICENCE_SECRET, this.d.readFile);
  }

  private licence(): string | undefined {
    const file = this.licenceFile();
    return file ? file.value : this.d.secrets.reveal(LICENCE_SECRET);
  }

  private refuseManaged(): void {
    if (this.switchManaged())
      throw new ApiError(
        "conflict",
        "The tunnel is turned on or off by the server's configuration (tunnel), so it can't be changed here. Change it there and restart the server.",
      );
  }

  /** Why the tunnel can't be turned on here, in plain words, or null. */
  private unavailableReason(): string | null {
    if (this.airGapped()) return "Air-gapped mode makes no outside calls, so the tunnel is off.";
    if (this.d.addon.presence() === "absent") return accountTools.ADDON_MISSING;
    // A licence the deployment gives needs no account.
    if (this.licenceFile()?.value) return null;
    if (this.d.account.info.features.tunnel?.available) return null;
    if (this.d.account.info.features.tunnel?.reason === "subscription_required")
      return "Remote access is $8/month for three machines, plus $2/month per additional machine. Add it from your TurnPanel account. Cloud access is included with its computer.";
    return "The tunnel needs a connected TurnPanel account. Remote access is an optional $8/month add-on.";
  }

  status(): TunnelStatus {
    const s = { ...this.stored(), enabled: this.enabled() };
    const reason = this.unavailableReason();
    const frontDoor = this.d.isFrontDoor();
    let state: TunnelStatus["state"];
    if (!s.enabled) state = "off";
    else if (!frontDoor) state = "not_front_door";
    else if (this.starting) state = "starting";
    else if (!this.started) state = this.lastError ? "error" : "disconnected";
    else if (this.connected) state = "connected";
    else state = this.lastError ? "error" : "starting";
    return {
      enabled: s.enabled,
      available: reason === null,
      reason,
      installed: this.d.addon.has("tunnel"),
      version: this.d.addon.version(),
      frontDoor,
      state,
      address: this.connected ? (this.address ?? s.hostname) : (s.hostname ?? null),
      lastError: this.lastError,
      managed: this.switchManaged(),
      name: s.hostname ? (s.hostname.split(".")[0] ?? null) : null,
      nameEditable: !this.licenceFile(),
      suggestedName: s.hostname ? null : suggestName(this.d.organizationName?.() ?? ""),
      domain:
        this.d.allowsCustomDomains?.() !== false && s.enabled && s.hostname ? (s.domains[0] ?? null) : null,
    };
  }

  /** The organization's own domains the tunnel serves now, for allowed origins and passkeys. */
  activeDomains(): string[] {
    if (this.d.allowsCustomDomains?.() === false) return [];
    const s = this.stored();
    return this.enabled() && s.hostname && !this.airGapped() ? s.domains : [];
  }

  /** The licence for a domain call: the stored one (a domain needs an address, so there is one). */
  private async licenceForDomains(): Promise<string> {
    if (this.airGapped())
      throw new ApiError(
        "unavailable_in_air_gap",
        "Air-gapped mode makes no outside calls, so domains can't be changed.",
      );
    if (!this.d.addon.has("tunnel-domains")) {
      if (this.d.addon.has("tunnel"))
        throw new ApiError(
          "unavailable",
          "Your own domain needs a newer TurnPanel add-on. Update TurnPanel, then try again.",
        );
      throw this.d.addon.missing();
    }
    if (!this.licenceFile()) await this.fetchLicence(null);
    const licence = this.licence();
    if (!licence || !this.stored().hostname)
      throw new ApiError("conflict", "Pick a name for the tunnel's address first: your domain points at it.");
    return licence;
  }

  /** Every domain on the licence, paid or not, with what to put in DNS and where to pay. Keeps the active list. */
  async domains(): Promise<{ domains: AddonTunnelDomain[]; payUrl: string }> {
    return this.readDomains(await this.licenceForDomains());
  }

  async addDomain(hostname: string): Promise<{ domains: AddonTunnelDomain[]; payUrl: string }> {
    if (this.d.allowsCustomDomains?.() === false)
      throw new ApiError("conflict", "Personal supports remote access through its TurnPanel tunnel address.");
    const licence = await this.licenceForDomains();
    await this.d.addon.tunnelAddDomain(licence, hostname);
    return this.domains();
  }

  async removeDomain(hostname: string): Promise<{ domains: AddonTunnelDomain[]; payUrl: string }> {
    const licence = await this.licenceForDomains();
    await this.d.addon.tunnelRemoveDomain(licence, hostname);
    this.save({ domains: this.stored().domains.filter((domain) => domain !== hostname.toLowerCase()) });
    return this.readDomains(licence);
  }

  private lastDomainsRead = 0;
  private domainsRead = 0;

  private async readDomains(licence: string): Promise<{ domains: AddonTunnelDomain[]; payUrl: string }> {
    const read = ++this.domainsRead;
    const result = await this.d.addon.tunnelDomains(licence);
    // A read started before removal may still contain the removed domain.
    if (read === this.domainsRead) this.keepActive(result.domains);
    return result;
  }

  private keepActive(domains: AddonTunnelDomain[]): void {
    if (this.d.allowsCustomDomains?.() === false) return;
    this.lastDomainsRead = Date.now();
    const active = domains.filter((d) => d.state === "active").map((d) => d.hostname);
    const before = this.stored().domains;
    if (active.join(",") !== before.join(",")) this.save({ domains: active });
  }

  /** Reads the active domains again when it has been a while (a domain becomes active minutes after it is paid). */
  private async refreshDomains(): Promise<void> {
    if (this.d.allowsCustomDomains?.() === false) return;
    if (Date.now() - this.lastDomainsRead < DOMAINS_EVERY_MS) return;
    if (!this.d.addon.has("tunnel-domains") || !this.stored().hostname) return;
    this.lastDomainsRead = Date.now();
    const licence = this.licence();
    if (!licence) return;
    await this.readDomains(licence).catch(() => undefined);
  }

  async enable(by: string): Promise<TunnelStatus> {
    this.refuseManaged();
    if (this.airGapped())
      throw new ApiError(
        "unavailable_in_air_gap",
        "Air-gapped mode makes no outside calls, so the tunnel can't be set up.",
      );
    if (!this.d.addon.has("tunnel")) throw this.d.addon.missing();
    if (this.licenceFile()?.value) {
      this.lastError = null;
      this.save({ enabled: true });
      await this.reconcile();
      return this.status();
    }
    const reason = this.unavailableReason();
    if (reason)
      throw new ApiError("conflict", `${reason} Connect it under Settings, TurnPanel account first.`);
    this.lastError = null;
    await this.fetchLicence(by);
    if (!this.stored().hostname)
      throw new ApiError("conflict", "Pick a name for the address first (Settings, Remote access).");
    this.save({ enabled: true });
    await this.reconcile();
    return this.status();
  }

  /** Gets the licence through the add-on with the account's token and keeps it, with its address. */
  private async fetchLicence(by: string | null): Promise<void> {
    if (!this.d.addon.has("tunnel-machines"))
      throw new ApiError(
        "unavailable",
        "Machine addresses need a newer TurnPanel add-on. Update TurnPanel, then try again.",
      );
    const token = await this.d.account.deviceToken();
    if (!token)
      throw new ApiError(
        "conflict",
        "Connect your TurnPanel account first: the tunnel's licence comes from it.",
      );
    const workspace = this.d.cluster.get<{ id: string }>("select id from workspace limit 1");
    if (!workspace) throw new ApiError("unavailable", "The workspace is not ready yet.");
    const licence = await this.d.addon.tunnelLicence(
      token,
      `tp2-${workspace.id}`,
      (this.d.organizationName?.() ?? "TurnPanel").slice(0, 128),
    );
    if (!licence.licence)
      throw new ApiError("unavailable", "TurnPanel sent no licence for the tunnel. Try again later.");
    this.d.secrets.put({ name: LICENCE_SECRET, value: licence.licence, by });
    this.save({ hostname: licence.hostname ?? null });
  }

  /** The licence for a name change: the stored one, or the account's, fetched now. */
  private async licenceForName(by: string): Promise<string> {
    if (this.licenceFile())
      throw new ApiError(
        "forbidden",
        "This address is managed by TurnPanel Cloud. Change it on the computer's page in your TurnPanel account.",
      );
    if (this.airGapped())
      throw new ApiError(
        "unavailable_in_air_gap",
        "Air-gapped mode makes no outside calls, so the address can't be changed.",
      );
    if (!this.d.addon.has("tunnel-address")) {
      if (this.d.addon.has("tunnel"))
        throw new ApiError(
          "unavailable",
          "Picking an address needs a newer TurnPanel add-on. Update TurnPanel, then try again.",
        );
      throw this.d.addon.missing();
    }
    const reason = this.unavailableReason();
    if (reason)
      throw new ApiError("conflict", `${reason} Connect it under Settings, TurnPanel account first.`);
    await this.fetchLicence(by);
    const licence = this.d.secrets.reveal(LICENCE_SECRET);
    if (!licence)
      throw new ApiError("unavailable", "TurnPanel sent no licence for the tunnel. Try again later.");
    return licence;
  }

  async checkName(
    name: string,
    by: string,
  ): Promise<{ name: string; hostname: string | null; available: boolean; reason: string | null }> {
    const licence = await this.licenceForName(by);
    const r = await this.d.addon.tunnelCheckName(licence, name);
    return { name: r.name, hostname: r.hostname ?? null, available: r.available, reason: r.reason ?? null };
  }

  /** Claims the name and turns the tunnel on. A licence that already holds a name keeps it. */
  async claim(name: string, by: string): Promise<TunnelStatus> {
    const licence = await this.licenceForName(by);
    const { address } = await this.d.addon.tunnelClaim(licence, name);
    if (address.name !== name.trim().toLowerCase()) {
      throw new ApiError(
        "conflict",
        `This installation already has the address ${address.hostname}. Rename it to change it.`,
        { reason: "machine_has_address", hostname: address.hostname },
      );
    }
    this.lastError = null;
    this.save({ hostname: address.hostname, enabled: this.switchManaged() ? this.stored().enabled : true });
    await this.restart();
    return this.status();
  }

  /** Renames the address. The add-on's tunnel is closed by the relay and finds the new name by itself. */
  async rename(name: string, by: string): Promise<TunnelStatus> {
    const licence = await this.licenceForName(by);
    const { address } = await this.d.addon.tunnelRename(licence, name);
    this.save({ hostname: address.hostname });
    this.address = address.hostname;
    return this.status();
  }

  /** Releases the address and turns the tunnel off; the licence stays, so a name can be claimed again. */
  async release(by: string): Promise<TunnelStatus> {
    const licence = await this.licenceForName(by);
    await this.d.addon.tunnelRelease(licence);
    ++this.domainsRead;
    this.save({ hostname: null, domains: [], enabled: this.switchManaged() ? this.stored().enabled : false });
    await this.stopTunnel();
    this.address = null;
    return this.status();
  }

  /** Starts the tunnel again, so a newly claimed address is the one it connects under. */
  private async restart(): Promise<void> {
    await this.stopTunnel();
    await this.reconcile();
  }

  async disable(): Promise<TunnelStatus> {
    this.refuseManaged();
    this.save({ enabled: false });
    await this.stopTunnel();
    this.d.secrets.delete(LICENCE_SECRET);
    return this.status();
  }

  /** Runs the tunnel exactly when it is enabled, this node is the front door, the workspace may reach outside and the add-on is here. */
  async reconcile(): Promise<void> {
    const mayRun =
      this.enabled() &&
      this.d.isFrontDoor() &&
      !this.airGapped() &&
      this.d.addon.has("tunnel") &&
      this.unavailableReason() === null;
    if (!mayRun) {
      await this.stopTunnel();
      return;
    }
    if (this.started) return;
    await this.startTunnel();
  }

  private async startTunnel(): Promise<void> {
    const listener = this.d.proxyListener();
    if (!listener) {
      this.lastError = "The proxy listener isn't running, so the tunnel has nothing to forward to.";
      return;
    }
    let licence = this.licence();
    if (!this.licenceFile()) {
      // Revalidate the installation credential on every fresh start, including after billing changes.
      try {
        await this.fetchLicence(null);
        licence = this.licence();
      } catch (err) {
        // Tried again at the next poll: at boot the add-on or the account service may not answer yet.
        this.lastError = (err as Error).message;
        this.ensureTimer();
        return;
      }
    }
    if (!licence) {
      const file = this.licenceFile();
      this.lastError = file
        ? "The tunnel's licence file (tunnel_licence_file) is missing or empty."
        : "The tunnel has no licence. Turn it off and on again to fetch one.";
      return;
    }
    this.starting = true;
    try {
      const device = this.d.device?.();
      await this.d.addon.tunnelStart({
        licence,
        forward: forwardOf(listener),
        ...(device ? { deviceId: device.id, deviceName: device.name } : {}),
      });
      this.started = true;
      this.lastError = null;
    } catch (err) {
      this.lastError = (err as Error).message;
    } finally {
      this.starting = false;
    }
    this.ensureTimer();
    if (this.started) await this.poll();
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), this.d.pollMs ?? 5000);
    this.timer.unref();
  }

  private markDisconnected(): void {
    if (!this.connected) return;
    this.connected = false;
    this.d.audit.record({
      actor: { type: "system", id: "system" },
      action: "tunnel.disconnected",
      outcome: "success",
      details: { address: this.address },
    });
  }

  /** Reads the add-on's tunnel status; audits a change, and starts the tunnel again if the add-on lost it. */
  async poll(): Promise<void> {
    if (this.unavailableReason() !== null) {
      await this.stopTunnel();
      return;
    }
    if (!this.started) {
      // A start that failed (the add-on was restarting) is tried again.
      await this.reconcile();
      return;
    }
    let s: AddonTunnelStatus;
    try {
      s = await this.d.addon.tunnelStatus();
    } catch (err) {
      this.lastError = (err as Error).message;
      this.markDisconnected();
      // The add-on may have restarted and forgotten the tunnel: the next poll starts it again.
      this.started = false;
      return;
    }
    if (s.address) this.address = s.address;
    if (s.state === "off") {
      // A restarted add-on starts with the tunnel off.
      this.markDisconnected();
      this.started = false;
      return;
    }
    if (s.state === "connected") {
      this.lastError = null;
      await this.refreshDomains();
    } else if (s.lastError) this.lastError = s.lastError;
    // The address the tunnel service gave is the one to show and keep: with a licence from the configuration (or one
    // carried here by a move) the stored name can be another machine's, from before (found 2026-11-13: a moved
    // organization showed, while it connected, an address it had used once and given up).
    if (s.state === "connected" && s.address && s.address !== this.stored().hostname)
      this.save({ hostname: s.address });
    if (s.state === "connected" && !this.connected) {
      this.connected = true;
      this.d.audit.record({
        actor: { type: "system", id: "system" },
        action: "tunnel.connected",
        outcome: "success",
        details: { address: this.address },
      });
    } else if (s.state !== "connected") this.markDisconnected();
  }

  private async stopTunnel(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const was = this.started;
    this.started = false;
    this.markDisconnected();
    if (was && this.d.addon.has("tunnel")) await this.d.addon.tunnelStop().catch(() => undefined);
  }

  async stop(): Promise<void> {
    await this.stopTunnel();
  }
}
