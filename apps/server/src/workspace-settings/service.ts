import { randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { ApiError, type AuditRecordInput, type Principal, type settingsTools } from "@turnpanel/api";
import { endpoint, SETTINGS, type ServerConfig, type SettingName } from "@turnpanel/config";
import { classifyAddress } from "../http/origin.js";
import { turnpanelOnly } from "../identity/sign-in-methods.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";
import { channelOfVersion } from "../updates/apply.js";
import { titleBarColour } from "./appearance.js";
import { logoUrl, storeLogo } from "./logo.js";

type View = settingsTools.WorkspaceSettings;
type SetInput = {
  name?: string | undefined;
  titleBarColour?: settingsTools.TitleBarColour | undefined;
  email?:
    | {
        host: string;
        port: number;
        security: "tls" | "starttls";
        username?: string | undefined;
        password?: string | undefined;
        from: string;
      }
    | null
    | undefined;
  https?:
    | {
        mode: "off" | "acme" | "tailscale" | "files";
        domain?: string | undefined;
        acmeEmail?: string | undefined;
        certFile?: string | undefined;
        keyFile?: string | undefined;
      }
    | undefined;
  telemetry?: { enabled: boolean } | undefined;
  signInWithTurnpanel?: boolean | undefined;
  emailSecondFactor?: boolean | undefined;
  alwaysAllow?: boolean | undefined;
  director?: boolean | undefined;
  lanSharing?: boolean | undefined;
  variant?: "personal" | "server" | undefined;
  variantOverride?: "personal" | "server" | null | undefined;
  updates?:
    | {
        checks?: boolean | undefined;
        channel?: "stable" | "beta" | "nightly" | undefined;
        policy?: "manual" | "notify" | "window" | undefined;
        window?: { startHour: number; hours: number } | undefined;
      }
    | undefined;
  internalAllow?: string[] | undefined;
  allowedAddresses?: string[] | undefined;
};

/** The settings an admin can change in the UI; everything else in packages/config is deployment-only. */
export const DB_SETTINGS: readonly SettingName[] = [
  "publicUrl",
  "httpsMode",
  "httpsAcmeEmail",
  "httpsCertFile",
  "httpsKeyFile",
  "smtpHost",
  "smtpPort",
  "smtpSecurity",
  "smtpUsername",
  "smtpPassword",
  "smtpFrom",
  "airGap",
  "variant",
  "signInWithTurnpanel",
  "emailSecondFactor",
  "alwaysAllow",
  "director",
  "lanSharing",
  "telemetry",
  "updateChecks",
  "updatePolicy",
  "updateWindowStart",
  "updateWindowHours",
  "releaseChannel",
  "internalAllow",
  "allowedAddresses",
];

const SMTP_PASSWORD_SECRET = "smtp.password";
const LOCKED_OUT =
  "This organization signs in only with TurnPanel (sign_in_methods), so turning Sign in with TurnPanel off would lock everyone out. Add another way to sign in first.";
const REDACTED = "[redacted]";

export interface SettingsHooks {
  /** Restarts the HTTPS provider with the new settings. Throws, with words that say what to do, when it can't work. */
  restartTls(): Promise<void>;
  /** The certificate provider's status, for the settings page. */
  tlsStatus(): {
    domain?: string | undefined;
    notAfter?: Date | undefined;
    lastError?: string | undefined;
    notes?: string[] | undefined;
  };
  /** Air-gapped mode changed: stop what reaches outside (the tunnel), drop open outside connections. */
  airGapChanged(enabled: boolean): void | Promise<void>;
  /** Telemetry or air-gapped mode changed: whatever was waiting to be sent is dropped. */
  telemetryChanged?(): void;
  /** The organization setting `director` changed: Directors stop or may carry on (director.md section 1). */
  directorChanged?(enabled: boolean): void | Promise<void>;
}

export interface WorkspaceSettingsDeps {
  config: ServerConfig;
  cluster: Database;
  secrets: WorkspaceSecrets;
  audit: { record(input: AuditRecordInput): unknown };
  hooks: SettingsHooks;
  /** This server's own version, whose channel is the default (updates/apply.ts channelOfVersion). */
  version?: string;
}

function asList(value: unknown): string[] {
  return Array.isArray(value) ? (value as string[]) : [];
}

/**
 * The workspace settings an admin sees and changes (config-and-air-gap.md section 1). Values the server's
 * configuration sets win and are shown read-only; the rest live in the directory and are applied to the running
 * configuration at once, so a change needs no restart.
 */
/** This machine's public addresses, the ones a domain's DNS record should point at (reaching.md section 2). */
function publicAddresses(): string[] {
  const found = new Set<string>();
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? [])
      if (!a.internal && classifyAddress(a.address) === "outside") found.add(a.address);
  return [...found];
}

type Variant = "personal" | "server";
const isVariant = (v: unknown): v is Variant => v === "personal" || v === "server";

export class WorkspaceSettingsService {
  /** The variant the server's configuration sets, kept so a developer override can be undone (screens.md section 7.1). */
  private configuredVariant: Variant = "server";
  /** Where telemetry goes and why not, once the telemetry service exists (it needs the add-on, built after this). */
  private telemetryStatus: (() => { sending: boolean; reason: string | null }) | undefined;
  /** Why sign-in codes can't be emailed, once mail exists; until then only SMTP being set up is known. */
  private codeMailStatus: (() => string | undefined) | undefined;

  constructor(private readonly d: WorkspaceSettingsDeps) {}

  /** Why sign-in codes can't be emailed now (notifications/mail.ts), for the emailed code setting. */
  useCodeMailStatus(status: () => string | undefined): void {
    this.codeMailStatus = status;
  }

  useTelemetryStatus(status: () => { sending: boolean; reason: string | null }): void {
    this.telemetryStatus = status;
  }

  private get values(): Record<string, unknown> {
    return this.d.config.values as unknown as Record<string, unknown>;
  }

  private workspaceJson(): Record<string, unknown> {
    const row = this.d.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    try {
      return row ? (JSON.parse(row.settings) as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  private saveWorkspaceJson(json: Record<string, unknown>): void {
    this.d.cluster.run("update workspace set settings = ?", [JSON.stringify(json)]);
  }

  primaryAddress(): string | undefined {
    const url = this.workspaceJson().primaryAddress;
    return typeof url === "string" ? url : undefined;
  }

  setPrimaryAddress(url: string, principal: Principal): void {
    const json = this.workspaceJson();
    if (json.primaryAddress === url) return;
    this.saveWorkspaceJson({ ...json, primaryAddress: url });
    this.d.audit.record({
      actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
      action: "workspace.setting_changed",
      outcome: "success",
      target: { type: "setting", name: "primaryAddress" },
      details: { old: json.primaryAddress ?? null, new: url, source: "ui" },
    });
  }

  /** Deployment policy follows the installed edition, including while previewing another edition. */
  isPersonalInstallation(): boolean {
    return this.configuredVariant === "personal";
  }

  private stored(): Record<string, unknown> {
    return (this.workspaceJson().config as Record<string, unknown> | undefined) ?? {};
  }

  private isManaged(name: SettingName): boolean {
    return this.d.config.sources[name] !== "default";
  }

  /**
   * Whether the organization allows telemetry now, read from the directory and not from the running configuration:
   * a change made through another node reaches the directory here, but this node's configuration only at its next
   * start. `marker` changes whenever the choice does, so off and on again in between is still noticed.
   */
  telemetryConsent(): { allowed: boolean; marker: string } {
    const json = this.workspaceJson();
    const stored = (json.config as Record<string, unknown> | undefined) ?? {};
    const on = (name: "telemetry" | "airGap") => {
      if (this.isManaged(name)) return this.values[name] === true;
      const parsed = SETTINGS[name].schema.safeParse(stored[SETTINGS[name].key]);
      return parsed.success && parsed.data === true;
    };
    return {
      allowed: on("telemetry") && !on("airGap"),
      marker: typeof json.telemetryMarker === "string" ? json.telemetryMarker : "",
    };
  }

  /**
   * At startup: records which keys the deployment manages, notes managed values that changed since the last start,
   * and applies the stored values of the others to the running configuration.
   */
  init(): void {
    const json = this.workspaceJson();
    const seen = (json.managedSeen as Record<string, unknown> | undefined) ?? {};
    const nextSeen: Record<string, unknown> = {};
    this.d.cluster.run("delete from workspace_settings_managed");
    for (const name of Object.keys(SETTINGS) as SettingName[]) {
      const source = this.d.config.sources[name];
      if (source === "default") continue;
      const def = SETTINGS[name];
      this.d.cluster.run("insert into workspace_settings_managed (key, source) values (?, ?)", [
        def.key,
        source,
      ]);
      const shown = def.secret ? REDACTED : this.values[name];
      nextSeen[def.key] = shown;
      if (JSON.stringify(seen[def.key]) !== JSON.stringify(shown)) {
        this.d.audit.record({
          actor: { type: "system", id: "system" },
          action: "workspace.setting_changed",
          outcome: "success",
          target: { type: "setting", name: def.key },
          details: { key: def.key, old: seen[def.key] ?? null, new: shown ?? null, source: "config" },
        });
      }
    }
    this.saveWorkspaceJson({ ...json, managedSeen: nextSeen });

    const stored = this.stored();
    // Older versions left the UI's domain in storage when HTTPS was turned off.
    if (stored.https_mode === "off" && !this.isManaged("publicUrl") && stored.public_url !== undefined) {
      delete stored.public_url;
      this.saveWorkspaceJson({ ...this.workspaceJson(), config: stored });
    }
    for (const name of DB_SETTINGS) {
      if (this.isManaged(name)) continue;
      const def = SETTINGS[name];
      if (def.secret) {
        const secret = this.d.secrets.reveal(SMTP_PASSWORD_SECRET);
        if (secret !== undefined) this.values[name] = secret;
        continue;
      }
      if (stored[def.key] !== undefined) {
        const parsed = def.schema.safeParse(stored[def.key]);
        if (parsed.success) this.values[name] = parsed.data;
      }
    }

    // The one setting Settings > Developer may take over from the configuration, for trying the other variant.
    this.configuredVariant = isVariant(this.values.variant) ? this.values.variant : "server";
    if (this.isPersonalInstallation()) {
      this.d.config.values.httpsMode = "off";
      delete this.d.config.values.publicUrl;
      delete this.d.config.values.caddyAdmin;
    }
    const override = this.workspaceJson().variantOverride;
    if (this.isManaged("variant") && isVariant(override)) this.values.variant = override;
  }

  get(): View {
    const v = this.d.config.values;
    const host = (() => {
      try {
        return v.publicUrl ? new URL(v.publicUrl).hostname : null;
      } catch {
        return null;
      }
    })();
    const tls = this.d.hooks.tlsStatus();
    const delivery = this.telemetryStatus?.();
    const telemetryEndpoint = endpoint("telemetry", this.d.config);
    const telemetry = delivery
      ? { enabled: v.telemetry === true, sending: delivery.sending, reason: delivery.reason }
      : {
          enabled: v.telemetry === true,
          sending: "url" in telemetryEndpoint,
          reason:
            "url" in telemetryEndpoint
              ? null
              : v.airGap
                ? "Air-gapped mode keeps telemetry off."
                : this.d.config.doNotTrack
                  ? "DO_NOT_TRACK is set on the server, so nothing is sent."
                  : !v.telemetry
                    ? null
                    : "This build has no TurnPanel add-on and no telemetry collector, so nothing is sent.",
        };
    return {
      name:
        this.d.cluster.get<{ name: string }>("select name from workspace limit 1")?.name ?? "Organization",
      logoUrl: logoUrl(this.d.cluster),
      titleBarColour: titleBarColour(this.d.cluster),
      publicUrl: v.publicUrl ?? null,
      email: {
        host: v.smtpHost ?? null,
        port: v.smtpPort ?? 587,
        security: v.smtpSecurity ?? "starttls",
        username: v.smtpUsername ?? null,
        from: v.smtpFrom ?? null,
        passwordSet: Boolean(v.smtpPassword),
        configured: Boolean(v.smtpHost && v.smtpFrom),
      },
      https: {
        mode: v.httpsMode ?? "off",
        domain: host,
        acmeEmail: v.httpsAcmeEmail ?? null,
        certFile: v.httpsCertFile ?? null,
        keyFile: v.httpsKeyFile ?? null,
        addresses: publicAddresses(),
        front: Boolean(v.caddyAdmin),
        status: {
          domain: tls.domain ?? null,
          notAfter: tls.notAfter ? tls.notAfter.toISOString() : null,
          lastError: tls.lastError ?? null,
          notes: tls.notes ?? [],
        },
      },
      telemetry,
      updates: {
        checks: v.updateChecks !== false,
        channel: v.releaseChannel ?? channelOfVersion(this.d.version ?? ""),
        policy: v.updatePolicy ?? "notify",
        window: { startHour: v.updateWindowStart ?? 3, hours: v.updateWindowHours ?? 2 },
      },
      airGap: v.airGap === true,
      variant: v.variant ?? "server",
      signInWithTurnpanel: v.signInWithTurnpanel !== false,
      emailSecondFactor: v.emailSecondFactor !== false,
      emailSecondFactorUnavailable:
        (this.codeMailStatus
          ? this.codeMailStatus()
          : v.smtpHost && v.smtpFrom
            ? undefined
            : "Email isn't set up, so sign-in codes can't be emailed.") ?? null,
      alwaysAllow: v.alwaysAllow !== false,
      director: v.director !== false,
      lanSharing: v.lanSharing !== false,
      internalAllow: asList(v.internalAllow),
      allowedAddresses: asList(v.allowedAddresses),
      managed: this.d.cluster
        .all<{ key: string; source: "env" | "file" }>(
          "select key, source from workspace_settings_managed order by key",
        )
        .map((r) => ({ key: r.key, source: r.source })),
      variantOverride: this.variantOverride(),
    };
  }

  private variantOverride(): View["variantOverride"] {
    const override = this.workspaceJson().variantOverride;
    return this.isManaged("variant") && isVariant(override)
      ? { variant: override, configured: this.configuredVariant }
      : null;
  }

  /** Settings > Developer: a variant over the configuration's, or null to go back to it. Audited like any change. */
  private setVariantOverride(variant: Variant | null, principal: Principal): void {
    if (!this.isManaged("variant"))
      throw new ApiError(
        "conflict",
        "The server's configuration doesn't set the variant, so there is nothing to override. Change it with variant.",
      );
    const old = this.values.variant ?? "server";
    const json = this.workspaceJson();
    if (variant === null) delete json.variantOverride;
    else json.variantOverride = variant;
    this.saveWorkspaceJson(json);
    this.values.variant = variant ?? this.configuredVariant;
    this.d.audit.record({
      actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
      action: "workspace.setting_changed",
      outcome: "success",
      target: { type: "setting", name: "variant" },
      details: { key: "variant", old, new: this.values.variant, source: "developer_override" },
    });
  }

  /** Sets (or with null removes) the organization's logo; returns its address. */
  setLogo(image: string | null, principal: Principal): string | null {
    return storeLogo(this.d.cluster, this.d.audit, principal, image);
  }

  /** Renames the organization: a column of its own, not a configuration key, so the config file never sets it. */
  private rename(name: string, principal: Principal): void {
    const next = name.trim();
    const old = this.get().name;
    if (!next || next === old) return;
    this.d.cluster.run("update workspace set name = ?", [next]);
    this.d.audit.record({
      actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
      action: "workspace.setting_changed",
      outcome: "success",
      target: { type: "setting", name: "name" },
      details: { key: "name", old, new: next, source: "ui" },
    });
  }

  /** Applies one change: validates, records, audits. Returns what changed. */
  private apply(changes: Partial<Record<SettingName, unknown>>, principal: Principal): SettingName[] {
    const names = Object.keys(changes) as SettingName[];
    for (const name of names) {
      if (this.isManaged(name)) {
        const def = SETTINGS[name];
        const where =
          this.d.config.sources[name] === "env" ? `TURNPANEL_${def.key.toUpperCase()}` : "the config file";
        throw new ApiError(
          "conflict",
          `${def.key} is managed by the server's configuration (${where}), so it can't be changed here. Change it there and restart the server.`,
        );
      }
    }
    const json = this.workspaceJson();
    const stored = { ...((json.config as Record<string, unknown> | undefined) ?? {}) };
    const done: SettingName[] = [];
    for (const name of names) {
      const def = SETTINGS[name];
      const raw = changes[name];
      const old = this.values[name];
      let value: unknown;
      if (raw === undefined || raw === null)
        value = def.default({ platform: process.platform, inDocker: false, home: "" });
      else {
        const parsed = def.schema.safeParse(raw);
        if (!parsed.success)
          throw new ApiError(
            "invalid_input",
            `${def.key} isn't valid: ${parsed.error.issues[0]?.message ?? "invalid value"}.`,
          );
        value = parsed.data;
      }
      if (JSON.stringify(old) === JSON.stringify(value)) continue;
      this.values[name] = value;
      if (def.secret) {
        if (value === undefined) this.d.secrets.delete(SMTP_PASSWORD_SECRET);
        else
          this.d.secrets.put({
            name: SMTP_PASSWORD_SECRET,
            value: value as string,
            by: principal.personId ?? null,
          });
      } else if (raw === undefined || raw === null) delete stored[def.key];
      else stored[def.key] = value;
      done.push(name);
      this.d.audit.record({
        actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
        action: "workspace.setting_changed",
        outcome: "success",
        target: { type: "setting", name: def.key },
        details: {
          key: def.key,
          old: def.secret ? (old === undefined ? null : REDACTED) : (old ?? null),
          new: def.secret ? (value === undefined ? null : REDACTED) : (value ?? null),
          source: "ui",
        },
      });
    }
    const consentChanged = done.includes("telemetry") || done.includes("airGap");
    this.saveWorkspaceJson({
      ...json,
      config: stored,
      ...(consentChanged ? { telemetryMarker: randomUUID() } : {}),
    });
    if (consentChanged) this.d.hooks.telemetryChanged?.();
    return done;
  }

  /** Reverts values in memory and storage to `before` when a later step fails. */
  private snapshot(): Partial<Record<SettingName, unknown>> {
    return Object.fromEntries(DB_SETTINGS.map((n) => [n, this.values[n]]));
  }

  async set(input: SetInput, principal: Principal): Promise<View> {
    if (this.isPersonalInstallation() && input.https && (input.https.mode !== "off" || input.https.domain))
      throw new ApiError("conflict", "Personal supports remote access through its TurnPanel tunnel address.");
    const before = this.snapshot();
    const storedBefore = { ...this.stored() };
    const changes: Partial<Record<SettingName, unknown>> = {};
    if (input.email !== undefined) {
      if (input.email === null) {
        Object.assign(changes, {
          smtpHost: null,
          smtpUsername: null,
          smtpFrom: null,
          smtpPassword: null,
        });
      } else {
        const e = input.email;
        Object.assign(changes, {
          smtpHost: e.host,
          smtpPort: e.port,
          smtpSecurity: e.security,
          smtpUsername: e.username || null,
          smtpFrom: e.from,
        });
        if (e.password !== undefined) changes.smtpPassword = e.password || null;
      }
    }
    let tlsTouched = false;
    if (input.https) {
      const h = input.https;
      tlsTouched = true;
      if (h.mode === "acme") {
        const domain = h.domain ?? this.get().https.domain ?? undefined;
        if (!domain)
          throw new ApiError(
            "invalid_input",
            "A certificate from Let's Encrypt needs the domain you own, such as turnpanel.example.org.",
          );
        changes.publicUrl = `https://${domain}`;
      } else if (h.mode === "off" && !this.isManaged("publicUrl")) changes.publicUrl = null;
      else if (h.domain) changes.publicUrl = `https://${h.domain}`;
      if (
        h.mode === "files" &&
        (!(h.certFile ?? this.d.config.values.httpsCertFile) ||
          !(h.keyFile ?? this.d.config.values.httpsKeyFile))
      )
        throw new ApiError(
          "invalid_input",
          "Your own certificate needs both the certificate file and the key file.",
        );
      changes.httpsMode = h.mode;
      if (h.acmeEmail !== undefined) changes.httpsAcmeEmail = h.acmeEmail;
      if (h.certFile !== undefined) changes.httpsCertFile = h.certFile;
      if (h.keyFile !== undefined) changes.httpsKeyFile = h.keyFile;
    }
    if (input.telemetry) changes.telemetry = input.telemetry.enabled;
    if (input.signInWithTurnpanel !== undefined) {
      // The only way in can't be switched off from inside: that would lock everyone out (identity.md section 3).
      if (input.signInWithTurnpanel === false && turnpanelOnly(this.d.config.values))
        throw new ApiError("conflict", LOCKED_OUT);
      changes.signInWithTurnpanel = input.signInWithTurnpanel;
    }
    if (input.emailSecondFactor !== undefined) changes.emailSecondFactor = input.emailSecondFactor;
    if (input.alwaysAllow !== undefined) changes.alwaysAllow = input.alwaysAllow;
    if (input.director !== undefined) changes.director = input.director;
    if (input.lanSharing !== undefined) changes.lanSharing = input.lanSharing;
    if (input.variant) changes.variant = input.variant;
    if (input.variantOverride !== undefined) this.setVariantOverride(input.variantOverride, principal);
    if (input.name !== undefined) this.rename(input.name, principal);
    if (input.titleBarColour !== undefined) {
      const old = titleBarColour(this.d.cluster);
      const json = this.workspaceJson();
      json.titleBarColour = input.titleBarColour;
      this.saveWorkspaceJson(json);
      this.d.audit.record({
        actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
        action: "workspace.setting_changed",
        outcome: "success",
        target: { type: "setting", name: "titleBarColour" },
        details: { key: "titleBarColour", old, new: input.titleBarColour, source: "ui" },
      });
    }
    if (input.updates) {
      const u = input.updates;
      if (u.checks !== undefined) changes.updateChecks = u.checks;
      if (u.channel) changes.releaseChannel = u.channel;
      if (u.policy) changes.updatePolicy = u.policy;
      if (u.window) {
        changes.updateWindowStart = u.window.startHour;
        changes.updateWindowHours = u.window.hours;
      }
    }
    if (input.internalAllow) changes.internalAllow = input.internalAllow.map((s) => s.trim()).filter(Boolean);
    if (input.allowedAddresses)
      changes.allowedAddresses = input.allowedAddresses.map((s) => s.trim()).filter(Boolean);

    const touched = this.apply(changes, principal);
    if (touched.includes("director"))
      await this.d.hooks.directorChanged?.(this.d.config.values.director !== false);
    if (tlsTouched && touched.length > 0) {
      try {
        await this.d.hooks.restartTls();
      } catch (err) {
        // The old settings stay in force: a certificate that can't be obtained must not lock people out.
        for (const [name, value] of Object.entries(before)) this.values[name] = value;
        this.saveWorkspaceJson({ ...this.workspaceJson(), config: storedBefore });
        await this.d.hooks.restartTls().catch(() => {});
        throw new ApiError(
          "conflict",
          `HTTPS couldn't be turned on: ${(err as Error).message} Nothing was changed.`,
        );
      }
    }
    return this.get();
  }

  /** Air-gapped mode on or off (config-and-air-gap.md section 6). Leaving needs a second confirmation. */
  async setAirGap(
    enabled: boolean,
    confirm: boolean,
    principal: Principal,
  ): Promise<{ airGap: boolean; managedByConfig: boolean }> {
    const current = this.d.config.values.airGap === true;
    if (this.isManaged("airGap"))
      throw new ApiError(
        "conflict",
        "Air-gapped mode is set by the server's configuration (TURNPANEL_AIR_GAP or the config file), so it can't be changed here.",
      );
    if (current === enabled) return { airGap: current, managedByConfig: false };
    if (enabled && turnpanelOnly(this.d.config.values))
      throw new ApiError(
        "conflict",
        "This organization signs in only with TurnPanel, which air-gapped mode turns off, so nobody could sign in. Add another way to sign in (sign_in_methods) first.",
      );
    if (!enabled && !confirm) {
      throw new ApiError(
        "conflict",
        "Leaving air-gapped mode lets this organization make outside calls again: update checks, the account, model providers and web search. Send the call again with confirm: true to leave it.",
        { needsConfirmation: true },
      );
    }
    this.apply({ airGap: enabled }, principal);
    this.d.audit.record({
      actor: { type: "person", id: principal.personId ?? "unknown", via: "session" },
      action: "air_gap.changed",
      outcome: "success",
      target: { type: "setting", name: "air_gap" },
      details: { enabled },
    });
    await this.d.hooks.airGapChanged(enabled);
    return { airGap: enabled, managedByConfig: false };
  }
}
