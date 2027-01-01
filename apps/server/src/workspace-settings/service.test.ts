import { randomBytes } from "node:crypto";
import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import { describe, expect, it } from "vitest";
import { Harness } from "../identity/harness.js";
import { loadOrCreateWorkspaceDataKey } from "../secrets/workspace-key.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { session } from "../testing/fakes.js";
import { WorkspaceSettingsService } from "./service.js";

function setup(env: Record<string, string> = {}) {
  const h = new Harness();
  h.db.run(
    "insert or ignore into workspace (id, name, created_at) values ('wsp_t', 'Test', '2030-01-01T00:00:00Z')",
  );
  const config: ServerConfig = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: "/tmp/tp-x", ...env },
    platform: "linux",
    home: "/tmp",
  });
  const secrets = new WorkspaceSecrets(h.db, loadOrCreateWorkspaceDataKey(h.db, "node_a", randomBytes(32)));
  const events: string[] = [];
  let telemetryChanges = 0;
  let tls = 0;
  let failTls = false;
  const service = new WorkspaceSettingsService({
    config,
    cluster: h.db,
    secrets,
    audit: h.audit,
    hooks: {
      restartTls: async () => {
        tls++;
        if (failTls) throw new Error("Let's Encrypt refused the domain.");
      },
      tlsStatus: () => ({}),
      airGapChanged: (on) => void events.push(`airgap:${on}`),
      telemetryChanged: () => void telemetryChanges++,
    },
  });
  service.init();
  return {
    h,
    config,
    service,
    secrets,
    events,
    telemetryChanges: () => telemetryChanges,
    tlsRestarts: () => tls,
    failTls: () => (failTls = true),
  };
}
const admin = session("usr_sam");

describe("organization settings", () => {
  it("applies a change to the running configuration at once, so nothing needs a restart", async () => {
    const s = setup();
    expect(s.config.values.airGap).toBe(false);
    await s.service.setAirGap(true, false, admin);
    // The egress proxy and the broker read this very value on every connection and call.
    expect(s.config.values.airGap).toBe(true);
    expect(s.events).toEqual(["airgap:true"]);
    expect(s.h.audit.actions()).toEqual(
      expect.arrayContaining(["air_gap.changed", "workspace.setting_changed"]),
    );
  });

  it("needs the second confirmation to leave air-gapped mode", async () => {
    const s = setup();
    await s.service.setAirGap(true, false, admin);
    await expect(s.service.setAirGap(false, false, admin)).rejects.toMatchObject({
      code: "conflict",
      details: { needsConfirmation: true },
    });
    expect(s.config.values.airGap).toBe(true);
    await s.service.setAirGap(false, true, admin);
    expect(s.config.values.airGap).toBe(false);
  });

  it("stores the SMTP password as an organization secret and never in the settings or the audit log", async () => {
    const s = setup();
    await s.service.set(
      {
        email: {
          host: "smtp.example.org",
          port: 587,
          security: "starttls",
          password: "hunter2-hunter2",
          from: "noreply@example.org",
        },
      },
      admin,
    );
    expect(s.secrets.reveal("smtp.password")).toBe("hunter2-hunter2");
    const stored = s.h.db.get<{ settings: string }>("select settings from workspace limit 1")?.settings ?? "";
    expect(stored).not.toContain("hunter2");
    expect(JSON.stringify(s.h.audit.events)).not.toContain("hunter2");
    expect(s.service.get().email).toMatchObject({ passwordSet: true, configured: true });
    // Turning email off removes the secret too.
    await s.service.set({ email: null }, admin);
    expect(s.secrets.reveal("smtp.password")).toBeUndefined();
    expect(s.service.get().email.configured).toBe(false);
  });

  it("puts the old values back when the HTTPS provider can't be started", async () => {
    const s = setup();
    s.failTls();
    await expect(
      s.service.set(
        { https: { mode: "acme", domain: "turnpanel.example.org", acmeEmail: "sam@example.org" } },
        admin,
      ),
    ).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("Nothing was changed") });
    expect(s.config.values.httpsMode).toBe("off");
    expect(s.config.values.publicUrl).toBeUndefined();
    const stored = JSON.parse(
      s.h.db.get<{ settings: string }>("select settings from workspace limit 1")?.settings ?? "{}",
    );
    expect(stored.config?.https_mode).toBeUndefined();
  });

  it("reads the telemetry readout from the telemetry service once it exists", () => {
    const s = setup({ TURNPANEL_TELEMETRY: "on" });
    expect(s.service.get().telemetry).toMatchObject({ enabled: true, sending: false });
    expect(s.service.get().telemetry.reason).toMatch(/no TurnPanel add-on and no telemetry collector/);
    s.service.useTelemetryStatus(() => ({ sending: true, reason: null }));
    expect(s.service.get().telemetry).toEqual({ enabled: true, sending: true, reason: null });
  });

  it("makes the public URL from the domain for a certificate TurnPanel obtains", async () => {
    const s = setup();
    await s.service.set({ https: { mode: "acme", domain: "turnpanel.example.org" } }, admin);
    expect(s.config.values.publicUrl).toBe("https://turnpanel.example.org");
    expect(s.tlsRestarts()).toBe(1);
    expect(s.service.get().https.domain).toBe("turnpanel.example.org");
  });

  it("removes the UI domain when turning HTTPS off and preserves a deployment address", async () => {
    const s = setup();
    await s.service.set({ https: { mode: "acme", domain: "turnpanel.example.org" } }, admin);
    await s.service.set({ https: { mode: "off" } }, admin);
    s.service.init();
    expect(s.service.get().https.domain).toBeNull();
    expect(s.config.values.publicUrl).toBeUndefined();

    const managed = setup({ TURNPANEL_PUBLIC_URL: "https://proxy.example.org" });
    await managed.service.set({ https: { mode: "off" } }, admin);
    expect(managed.config.values.publicUrl).toBe("https://proxy.example.org");
  });

  it("discards a stale domain left by an earlier HTTPS switch", () => {
    const s = setup();
    s.h.db.run("update workspace set settings = ?", [
      JSON.stringify({ config: { https_mode: "off", public_url: "https://turnpanel.example.org" } }),
    ]);
    s.service.init();
    expect(s.config.values.publicUrl).toBeUndefined();
    expect(s.service.get().https.domain).toBeNull();
  });

  it("refuses managed keys, naming the variable, and audits a managed value that changed since the last start", async () => {
    const s = setup({ TURNPANEL_TELEMETRY: "on" });
    await expect(s.service.set({ telemetry: { enabled: false } }, admin)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("TURNPANEL_TELEMETRY"),
    });
    const startup = s.h.audit.events.find((e) => e.details?.key === "telemetry");
    expect(startup?.details).toMatchObject({ source: "config", new: true });
    // The same value on the next start says nothing new.
    const before = s.h.audit.events.length;
    s.service.init();
    expect(s.h.audit.events.length).toBe(before);
  });

  it("rejects values that don't fit the setting, saying which", async () => {
    const s = setup();
    await expect(
      s.service.set({ updates: { window: { startHour: 3, hours: 2 }, channel: "weekly" as never } }, admin),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringContaining("release_channel"),
    });
  });

  it("lets an admin turn Always allow off for every space, at once", async () => {
    const s = setup();
    expect(s.service.get().alwaysAllow).toBe(true);
    const out = await s.service.set({ alwaysAllow: false }, admin);
    expect(out.alwaysAllow).toBe(false);
    expect(s.config.values.alwaysAllow).toBe(false);
    expect(s.h.audit.actions()).toContain("workspace.setting_changed");
  });

  it("lets an admin turn sharing port forwards on the local network off, at once", async () => {
    const s = setup();
    expect(s.service.get().lanSharing).toBe(true);
    const out = await s.service.set({ lanSharing: false }, admin);
    expect(out.lanSharing).toBe(false);
    expect(s.config.values.lanSharing).toBe(false);
    expect(s.h.audit.actions()).toContain("workspace.setting_changed");
  });
});

describe("title bar colour", () => {
  it("persists the choice in the directory, audits it and restores Default", async () => {
    const s = setup();
    expect(s.service.get().titleBarColour).toBe("default");
    expect((await s.service.set({ titleBarColour: "ocean" }, admin)).titleBarColour).toBe("ocean");
    expect(
      JSON.parse(s.h.db.get<{ settings: string }>("select settings from workspace")?.settings ?? "{}")
        .titleBarColour,
    ).toBe("ocean");
    s.service.init();
    expect(s.service.get().titleBarColour).toBe("ocean");
    expect(s.h.audit.actions()).toContain("workspace.setting_changed");
    expect((await s.service.set({ titleBarColour: "default" }, admin)).titleBarColour).toBe("default");
  });
});

describe("when sign_in_methods names only turnpanel", () => {
  it("refuses changes that would turn the only way in off", async () => {
    const s = setup({ TURNPANEL_SIGN_IN_METHODS: "turnpanel" });
    await expect(s.service.set({ signInWithTurnpanel: false }, admin)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("lock everyone out"),
    });
    await expect(s.service.setAirGap(true, false, admin)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("air-gapped mode turns off"),
    });
    expect(s.config.values.signInWithTurnpanel).toBe(true);
    expect(s.config.values.airGap).toBe(false);
    // Another way in listed, both are fine again.
    const t = setup({ TURNPANEL_SIGN_IN_METHODS: "turnpanel,passkey" });
    await t.service.set({ signInWithTurnpanel: false }, admin);
    expect(t.config.values.signInWithTurnpanel).toBe(false);
  });
});

describe("the emailed code after a password", () => {
  it("is on by default, says why it can't apply without email, and turns off and on", async () => {
    const s = setup();
    const view = s.service.get();
    expect(view.emailSecondFactor).toBe(true);
    expect(view.emailSecondFactorUnavailable).toMatch(/Email isn't set up/);
    s.service.useCodeMailStatus(() => undefined);
    expect(s.service.get().emailSecondFactorUnavailable).toBeNull();
    await s.service.set({ emailSecondFactor: false }, admin);
    expect(s.config.values.emailSecondFactor).toBe(false);
    expect(s.service.get().emailSecondFactor).toBe(false);
    await s.service.set({ emailSecondFactor: true }, admin);
    expect(s.config.values.emailSecondFactor).toBe(true);
  });

  it("can be set by the server's configuration", () => {
    const s = setup({ TURNPANEL_EMAIL_SECOND_FACTOR: "false" });
    expect(s.service.get().emailSecondFactor).toBe(false);
  });
});

describe("telemetry consent", () => {
  it("changes its marker with telemetry and air-gapped mode, and with nothing else", async () => {
    const s = setup();
    expect(s.service.telemetryConsent()).toEqual({ allowed: false, marker: "" });
    await s.service.set({ telemetry: { enabled: true } }, admin);
    const on = s.service.telemetryConsent();
    expect(on.allowed).toBe(true);
    await s.service.set({ updates: { checks: false } }, admin);
    // Saying the same thing again is not a change.
    await s.service.set({ telemetry: { enabled: true } }, admin);
    expect(s.service.telemetryConsent()).toEqual(on);
    expect(s.telemetryChanges()).toBe(1);

    await s.service.set({ telemetry: { enabled: false } }, admin);
    await s.service.set({ telemetry: { enabled: true } }, admin);
    const again = s.service.telemetryConsent();
    expect(again.allowed).toBe(true);
    expect(again.marker).not.toBe(on.marker);

    await s.service.setAirGap(true, false, admin);
    expect(s.service.telemetryConsent().allowed).toBe(false);
    await s.service.setAirGap(false, true, admin);
    expect(s.service.telemetryConsent().marker).not.toBe(again.marker);
    expect(s.telemetryChanges()).toBe(5);
  });

  it("reads what the directory holds, which another node may have changed", async () => {
    const s = setup();
    await s.service.set({ telemetry: { enabled: true } }, admin);
    // As replication leaves it after an admin turns telemetry off through another node.
    s.h.db.run("update workspace set settings = ?", [
      JSON.stringify({ config: { telemetry: false }, telemetryMarker: "from-another-node" }),
    ]);
    expect(s.config.values.telemetry).toBe(true);
    expect(s.service.telemetryConsent()).toEqual({ allowed: false, marker: "from-another-node" });
  });

  it("keeps the deployment's own setting over the stored one", () => {
    const s = setup({ TURNPANEL_TELEMETRY: "on" });
    s.h.db.run("update workspace set settings = ?", [JSON.stringify({ config: { telemetry: false } })]);
    expect(s.service.telemetryConsent().allowed).toBe(true);
  });
});
