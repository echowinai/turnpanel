import { describe, expect, it } from "vitest";
import { endpoint } from "./endpoints.js";
import { loadServerConfig } from "./load.js";

const base = { platform: "darwin" as const, home: "/Users/sam" };

describe("server configuration", () => {
  it("discovers only the installation worker and respects explicit overrides", () => {
    for (const platform of ["darwin", "linux"] as const) {
      const config = loadServerConfig({ platform, env: {} });
      expect(config.values.localVoiceWorker).toMatch(/^\/.*\/scripts\/local-voice\/run.sh$/);
      expect(config.sources.localVoiceWorker).toBe("default");
    }
    expect(loadServerConfig({ platform: "win32", env: {} }).values.localVoiceWorker).toBeUndefined();
    const readFile = () => 'local_voice_worker = "/opt/speech/worker"';
    const env = { TURNPANEL_CONFIG: "/etc/example.toml" };
    expect(loadServerConfig({ env, readFile }).values.localVoiceWorker).toBe("/opt/speech/worker");
    expect(
      loadServerConfig({ env: { ...env, TURNPANEL_LOCAL_VOICE_WORKER: "off" }, readFile }).values
        .localVoiceWorker,
    ).toBe("off");
  });

  it("uses per-OS defaults", () => {
    expect(loadServerConfig({ ...base, env: {} }).values.listen).toBe("127.0.0.1:7337");
    expect(loadServerConfig({ ...base, platform: "linux", env: {} }).values.listen).toBe("0.0.0.0:7337");
    expect(
      loadServerConfig({ ...base, env: { TURNPANEL_IN_DOCKER: "1" }, readFile: () => "" }).values.dataDir,
    ).toBe("/data");
  });

  it("listens for other nodes on loopback on a desktop and everywhere on Linux and Docker", () => {
    expect(loadServerConfig({ ...base, env: {} }).values.clusterListen).toBe("127.0.0.1:7338");
    expect(loadServerConfig({ ...base, platform: "win32", env: {} }).values.clusterListen).toBe(
      "127.0.0.1:7339",
    );
    expect(loadServerConfig({ ...base, platform: "linux", env: {} }).values.clusterListen).toBe(
      "0.0.0.0:7338",
    );
    expect(
      loadServerConfig({
        ...base,
        env: { TURNPANEL_IN_DOCKER: "1", TURNPANEL_CLUSTER_LISTEN: "10.0.0.5:9000" },
        readFile: () => "",
      }).values.clusterListen,
    ).toBe("10.0.0.5:9000");
  });

  it("prefers the environment over the config file and records the source", () => {
    const cfg = loadServerConfig({
      ...base,
      env: { TURNPANEL_CONFIG: "/etc/tp.toml", TURNPANEL_LISTEN: "0.0.0.0:9000" },
      readFile: () => 'listen = "127.0.0.1:1"\nair_gap = true\n',
    });
    expect(cfg.values.listen).toBe("0.0.0.0:9000");
    expect(cfg.sources.listen).toBe("env");
    expect(cfg.values.airGap).toBe(true);
    expect(cfg.sources.airGap).toBe("file");
    expect(cfg.sources.telemetry).toBe("default");
  });

  it("reads the config TurnPanel Cloud's fleet agent writes (cloud-protocol.md section 2)", () => {
    const toml = [
      'account_device_token_file = "/etc/turnpanel/secrets/account-token"',
      'tunnel_licence_file = "/etc/turnpanel/secrets/tunnel-licence"',
      'sign_in_methods = ["turnpanel"]',
      "direct_listener = false",
      'update_policy = "manual"',
      'mail_transport = "turnpanel"',
      'proxy_socket = "/run/turnpanel/proxy.sock"',
      "tunnel = true",
    ].join("\n");
    const cfg = loadServerConfig({
      ...base,
      platform: "linux",
      env: { TURNPANEL_CONFIG: "/etc/turnpanel/turnpanel.toml" },
      readFile: () => toml,
    });
    expect(cfg.values).toMatchObject({
      accountDeviceTokenFile: "/etc/turnpanel/secrets/account-token",
      tunnelLicenceFile: "/etc/turnpanel/secrets/tunnel-licence",
      directListener: false,
      tunnel: true,
      proxySocket: "/run/turnpanel/proxy.sock",
    });
    expect(cfg.sources.directListener).toBe("file");
    expect(cfg.sources.tunnel).toBe("file");
  });

  it("runs the direct listener and leaves the tunnel to admins unless told otherwise", () => {
    const cfg = loadServerConfig({ ...base, env: {} });
    expect(cfg.values.directListener).toBe(true);
    expect(cfg.values.tunnel).toBeUndefined();
    expect(cfg.sources.tunnel).toBe("default");
    expect(
      loadServerConfig({ ...base, env: { TURNPANEL_ACCOUNT_DEVICE_TOKEN_FILE: "/run/secrets/token" } }).values
        .accountDeviceTokenFile,
    ).toBe("/run/secrets/token");
  });

  it("refuses secrets given as plain environment values", () => {
    expect(() => loadServerConfig({ ...base, env: { TURNPANEL_SMTP_PASSWORD: "hunter2" } })).toThrow(/_FILE/);
    const cfg = loadServerConfig({
      ...base,
      env: { TURNPANEL_SMTP_PASSWORD_FILE: "/run/secrets/smtp" },
      readFile: () => "s3cret\n",
    });
    expect(cfg.values.smtpPassword).toBe("s3cret");
  });

  it("says which setting is invalid and what it is for", () => {
    expect(() => loadServerConfig({ ...base, env: { TURNPANEL_HTTPS_MODE: "maybe" } })).toThrow(
      /TURNPANEL_HTTPS_MODE.*HTTPS/,
    );
  });
});

describe("sign-in methods and the mail transport", () => {
  it("offer every way in and SMTP unless set", () => {
    const cfg = loadServerConfig({ ...base, env: {} });
    expect(cfg.values.signInMethods).toEqual(["password", "code", "passkey", "turnpanel"]);
    expect(cfg.values.mailTransport).toBe("smtp");
  });

  it("read a list from the config file or a comma list from the environment", () => {
    const file = loadServerConfig({
      ...base,
      env: { TURNPANEL_CONFIG: "/etc/turnpanel/turnpanel.toml" },
      readFile: () => 'sign_in_methods = ["turnpanel"]\nmail_transport = "turnpanel"\n',
    });
    expect(file.values.signInMethods).toEqual(["turnpanel"]);
    expect(file.values.mailTransport).toBe("turnpanel");
    expect(file.sources.signInMethods).toBe("file");
    expect(
      loadServerConfig({ ...base, env: { TURNPANEL_SIGN_IN_METHODS: "passkey, turnpanel,passkey" } }).values
        .signInMethods,
    ).toEqual(["passkey", "turnpanel"]);
  });

  it("refuse an empty list and names that aren't methods", () => {
    expect(() =>
      loadServerConfig({
        ...base,
        env: { TURNPANEL_CONFIG: "/etc/tp.toml" },
        readFile: () => "sign_in_methods = []\n",
      }),
    ).toThrow(/sign_in_methods.*at least one/);
    expect(() => loadServerConfig({ ...base, env: { TURNPANEL_SIGN_IN_METHODS: "google" } })).toThrow(
      /TURNPANEL_SIGN_IN_METHODS/,
    );
    expect(() => loadServerConfig({ ...base, env: { TURNPANEL_MAIL_TRANSPORT: "carrier-pigeon" } })).toThrow(
      /TURNPANEL_MAIL_TRANSPORT/,
    );
  });

  it("refuse only-turnpanel when the same configuration turns Sign in with TurnPanel off", () => {
    expect(() =>
      loadServerConfig({ ...base, env: { TURNPANEL_SIGN_IN_METHODS: "turnpanel", TURNPANEL_AIR_GAP: "on" } }),
    ).toThrow(/only turnpanel, but air_gap is on.*nobody could sign in/);
    expect(() =>
      loadServerConfig({
        ...base,
        env: { TURNPANEL_SIGN_IN_METHODS: "turnpanel", TURNPANEL_SIGN_IN_WITH_TURNPANEL: "off" },
      }),
    ).toThrow(/sign_in_with_turnpanel is off/);
    // Another way in is enough.
    expect(
      loadServerConfig({
        ...base,
        env: { TURNPANEL_SIGN_IN_METHODS: "turnpanel,passkey", TURNPANEL_AIR_GAP: "on" },
      }).values.signInMethods,
    ).toEqual(["turnpanel", "passkey"]);
  });
});

describe("outside endpoints", () => {
  it("are all off in air-gapped mode", () => {
    const cfg = loadServerConfig({ ...base, env: { TURNPANEL_AIR_GAP: "on" } });
    for (const name of ["updates", "addonManifest", "marketplace", "modelCatalogue"] as const) {
      expect(endpoint(name, cfg)).toEqual({ off: "air_gap" });
    }
  });

  it("keeps telemetry off unless switched on, configured and not refused by DO_NOT_TRACK", () => {
    expect(endpoint("telemetry", loadServerConfig({ ...base, env: {} }))).toEqual({ off: "switched_off" });
    expect(endpoint("telemetry", loadServerConfig({ ...base, env: { TURNPANEL_TELEMETRY: "on" } }))).toEqual({
      off: "not_configured",
    });
    expect(
      endpoint(
        "telemetry",
        loadServerConfig({ ...base, env: { TURNPANEL_TELEMETRY: "on", DO_NOT_TRACK: "1" } }),
      ),
    ).toEqual({ off: "switched_off" });
  });

  it("reads the add-on's development settings, refusing unsigned add-ons by default", () => {
    const plain = loadServerConfig({ ...base, env: {} });
    expect(plain.values.addonPath).toBeUndefined();
    expect(plain.values.addonUnsigned).toBe("refuse");
    const dev = loadServerConfig({
      ...base,
      env: { TURNPANEL_ADDON_PATH: "/Users/sam/addon/turnpanel-addon", TURNPANEL_ADDON_UNSIGNED: "allow" },
    });
    expect(dev.values.addonPath).toBe("/Users/sam/addon/turnpanel-addon");
    expect(dev.values.addonUnsigned).toBe("allow");
  });

  it("lets the marketplace be switched off or pointed elsewhere", () => {
    expect(
      endpoint("marketplace", loadServerConfig({ ...base, env: { TURNPANEL_MARKETPLACE: "off" } })),
    ).toEqual({
      off: "switched_off",
    });
    expect(
      endpoint(
        "marketplace",
        loadServerConfig({ ...base, env: { TURNPANEL_MARKETPLACE: "https://catalog.example.org" } }),
      ),
    ).toEqual({ url: "https://catalog.example.org" });
  });
});
