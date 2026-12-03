import { randomBytes } from "node:crypto";
import { accountTools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { forwardOf, suggestName, TunnelManager } from "./tunnel.js";

let fake: FakeAddon | undefined;
let tunnel: TunnelManager | undefined;
afterEach(async () => {
  await tunnel?.stop();
  await fake?.close();
  fake = undefined;
});

async function build(
  o: {
    noAddon?: boolean;
    airGap?: boolean;
    /** No TurnPanel account connected. */
    disconnected?: boolean;
    env?: Record<string, string>;
    files?: Record<string, string>;
  } = {},
) {
  fake = o.noAddon ? undefined : await startFakeAddon();
  const cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into workspace (id, name, created_at) values ('wks_one', 'Acme', '2026-10-01T00:00:00Z')",
  );
  const secrets = new WorkspaceSecrets(cluster, randomBytes(32));
  const events: { action: string; details?: Record<string, unknown> }[] = [];
  const frontDoor = { here: true };
  const config = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: "/tmp/x", ...(o.airGap ? { TURNPANEL_AIR_GAP: "on" } : {}), ...o.env },
    platform: "linux",
    home: "/tmp/x",
  });
  const entitlement: { available: boolean; reason?: string } = o.disconnected
    ? { available: false, reason: "not_connected" }
    : { available: true };
  const addon = fakeAddonClient(fake);
  tunnel = new TunnelManager({
    config,
    cluster,
    secrets,
    audit: { record: (e) => events.push(e as never) },
    addon,
    account: {
      deviceToken: async () => "acct-token-example-1",
      info: {
        features: {
          tunnel: entitlement,
        },
      },
    },
    isFrontDoor: () => frontDoor.here,
    proxyListener: () => "/srv/turnpanel-data/node/proxy.sock",
    device: () => ({ id: "tp2-node_fictional01", name: "Studio (TurnPanel v2, mac-mini)" }),
    organizationName: () => "Ada's Studio",
    pollMs: 20,
    readFile: (path) => {
      const value = o.files?.[path];
      if (value === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return value;
    },
  });
  return { tunnel, secrets, events, frontDoor, fake, entitlement, addon };
}

describe("the tunnel through the add-on", () => {
  it("replaces a cached licence before claiming and scopes the grant to the stable workspace id", async () => {
    const { tunnel, secrets, fake } = await build();
    secrets.put({ name: "tunnel.licence", value: "rejected-old-credential", by: "usr_sam" });
    if (fake?.state.licence) fake.state.licence.hostname = null;
    const result = await tunnel.claim("studio", "usr_sam");
    expect(result.address).toBe("studio.tunnel.example.org");
    expect(secrets.reveal("tunnel.licence")).toBe("lic-example-123");
    expect(fake?.calls("/v1/tunnel/licence")[0]?.body).toEqual({
      machineId: "tp2-wks_one",
      machineName: "Ada's Studio",
    });
  });
  it("refuses an older add-on before it can return a shared account credential", async () => {
    const { tunnel, fake } = await build();
    if (fake) fake.state.features = fake.state.features.filter((f) => f !== "tunnel-machines");
    await expect(tunnel.checkName("studio", "usr_sam")).rejects.toMatchObject({ code: "unavailable" });
    expect(fake?.calls("/v1/tunnel/licence")).toHaveLength(0);
  });
  it("gets the licence, keeps it as an organization secret, starts on the front door and audits the connection", async () => {
    const { tunnel, secrets, events, fake } = await build();
    const on = await tunnel.enable("usr_sam");
    expect(on).toMatchObject({
      enabled: true,
      available: true,
      installed: true,
      version: "1.0.0",
      state: "connected",
      address: "sam-studio.tunnel.example.org",
    });
    expect(secrets.reveal("tunnel.licence")).toBe("lic-example-123");
    expect(fake?.calls("/v1/tunnel/start")[0]?.body).toEqual({
      licence: "lic-example-123",
      forward: "unix:/srv/turnpanel-data/node/proxy.sock",
      // Named, so the tunnel service keeps this machine apart from others on the same licence.
      deviceId: "tp2-node_fictional01",
      deviceName: "Studio (TurnPanel v2, mac-mini)",
    });
    expect(events.map((e) => e.action)).toEqual(["tunnel.connected"]);

    const off = await tunnel.disable();
    expect(off).toMatchObject({ enabled: false, state: "off" });
    expect(fake?.calls("/v1/tunnel/stop")).toHaveLength(1);
    expect(secrets.reveal("tunnel.licence")).toBeUndefined();
    expect(events.map((e) => e.action)).toEqual(["tunnel.connected", "tunnel.disconnected"]);
  });

  it("stops a cached active relay when the remote-access subscription ends", async () => {
    const { tunnel, entitlement, fake } = await build();
    await tunnel.enable("usr_sam");
    entitlement.available = false;
    entitlement.reason = "subscription_required";
    await tunnel.poll();
    expect(fake?.calls("/v1/tunnel/stop")).toHaveLength(1);
    expect(tunnel.status()).toMatchObject({ available: false, reason: expect.stringContaining("$8/month") });
    await expect(tunnel.enable("usr_sam")).rejects.toThrow("$8/month");
  });

  it("runs only on the front door and stops elsewhere", async () => {
    const { tunnel, frontDoor, fake } = await build();
    await tunnel.enable("usr_sam");
    frontDoor.here = false;
    await tunnel.reconcile();
    expect(tunnel.status().state).toBe("not_front_door");
    expect(fake?.calls("/v1/tunnel/stop")).toHaveLength(1);
    frontDoor.here = true;
    await tunnel.reconcile();
    expect(tunnel.status().state).toBe("connected");
    expect(fake?.calls("/v1/tunnel/start")).toHaveLength(2);
  });

  it("starts the tunnel again when a restarted add-on has it off", async () => {
    const { tunnel, fake, events } = await build();
    await tunnel.enable("usr_sam");
    if (fake) fake.state.tunnel = { state: "off", since: "2026-10-26T01:00:00Z" };
    const end = Date.now() + 2000;
    while (Date.now() < end && (fake?.calls("/v1/tunnel/start").length ?? 0) < 2)
      await new Promise((r) => setTimeout(r, 10));
    expect(fake?.calls("/v1/tunnel/start")).toHaveLength(2);
    expect(events.map((e) => e.action)).toContain("tunnel.disconnected");
  });

  it("says why it can't be turned on: no account, air-gapped mode, or no add-on", async () => {
    const off = await build({ disconnected: true });
    expect(off.tunnel.status()).toMatchObject({
      available: false,
      reason: expect.stringMatching(/connected TurnPanel account/),
    });
    await expect(off.tunnel.enable("usr_sam")).rejects.toMatchObject({ code: "conflict" });
    await off.fake?.close();

    const gapped = await build({ airGap: true });
    await expect(gapped.tunnel.enable("usr_sam")).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    expect(gapped.fake?.requests).toEqual([]);
    await gapped.fake?.close();

    const none = await build({ noAddon: true });
    expect(none.tunnel.status()).toMatchObject({
      available: false,
      installed: false,
      reason: accountTools.ADDON_MISSING,
    });
    await expect(none.tunnel.enable("usr_sam")).rejects.toMatchObject({
      code: "unavailable",
      message: accountTools.ADDON_MISSING,
    });
  });

  it("picks a name: suggests one, checks it, claims it and turns the tunnel on", async () => {
    const { tunnel, secrets, fake } = await build();
    if (fake?.state.licence) fake.state.licence.hostname = null;
    expect(tunnel.status()).toMatchObject({
      name: null,
      nameEditable: true,
      suggestedName: "adas-studio",
      address: null,
    });

    expect(await tunnel.checkName("ada-studio", "usr_sam")).toEqual({
      name: "ada-studio",
      hostname: "ada-studio.tunnel.example.org",
      available: true,
      reason: null,
    });
    // Checking fetched the account's licence; nothing was claimed or started.
    expect(secrets.reveal("tunnel.licence")).toBe("lic-example-123");
    expect(fake?.calls("/v1/tunnel/start")).toEqual([]);
    expect(await tunnel.checkName("taken-name", "usr_sam")).toMatchObject({
      available: false,
      reason: "That name is taken.",
    });
    await expect(tunnel.claim("taken-name", "usr_sam")).rejects.toMatchObject({ code: "conflict" });
    // An address is needed before the switch does anything.
    await expect(tunnel.enable("usr_sam")).rejects.toMatchObject({
      message: expect.stringMatching(/Pick a name/),
    });

    const on = await tunnel.claim("ada-studio", "usr_sam");
    expect(on).toMatchObject({
      enabled: true,
      state: "connected",
      name: "ada-studio",
      address: "ada-studio.tunnel.example.org",
      suggestedName: null,
    });
    expect(fake?.calls("/v1/tunnel/address/claim").at(-1)?.body).toEqual({
      licence: "lic-example-123",
      name: "ada-studio",
    });
  });

  it("refuses to claim another name when this installation already has one, and changes nothing", async () => {
    const { tunnel, fake } = await build();
    if (fake?.state.licence) fake.state.licence.hostname = "ada-studio.tunnel.example.org";
    await expect(tunnel.claim("second-machine", "usr_sam")).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "machine_has_address", hostname: "ada-studio.tunnel.example.org" },
    });
    expect(tunnel.status()).toMatchObject({ enabled: false });
    expect(fake?.calls("/v1/tunnel/start")).toEqual([]);
  });

  it("renames and releases the address", async () => {
    const { tunnel, fake } = await build();
    await tunnel.enable("usr_sam");
    const renamed = await tunnel.rename("ada-new", "usr_sam");
    expect(renamed).toMatchObject({ name: "ada-new", address: "ada-new.tunnel.example.org", enabled: true });
    await expect(tunnel.rename("taken-name", "usr_sam")).rejects.toMatchObject({ code: "conflict" });

    const released = await tunnel.release("usr_sam");
    expect(released).toMatchObject({
      enabled: false,
      state: "off",
      name: null,
      address: null,
      suggestedName: "adas-studio",
    });
    expect(fake?.calls("/v1/tunnel/stop").length).toBeGreaterThan(0);
  });

  it("adds, lists and removes the organization's own domains, and keeps the active ones for the public address", async () => {
    const { tunnel, fake } = await build();
    await tunnel.enable("usr_sam");
    const added = await tunnel.addDomain("app.example.com");
    expect(added).toEqual({
      payUrl: "https://pay.example.test/domains",
      domains: [
        {
          hostname: "app.example.com",
          target: "sam-studio.tunnel.example.org",
          paid: false,
          state: "awaiting_payment",
          records: [{ type: "CNAME", name: "app.example.com", value: "sam-studio.tunnel.example.org" }],
          error: null,
          createdAt: 1,
        },
      ],
    });
    // Not paid: not the address, and no origin.
    expect(tunnel.activeDomains()).toEqual([]);
    expect(tunnel.status().domain).toBeNull();

    // Paid and active (TurnPanel's site and Cloudflare did their part): the next read keeps it.
    for (const d of fake?.state.domains ?? []) d.state = "active";
    await tunnel.domains();
    expect(tunnel.activeDomains()).toEqual(["app.example.com"]);
    expect(tunnel.status()).toMatchObject({
      domain: "app.example.com",
      address: "sam-studio.tunnel.example.org",
    });

    expect((await tunnel.removeDomain("app.example.com")).domains).toEqual([]);
    expect(tunnel.activeDomains()).toEqual([]);
    // Released, the address takes its domains with it.
    await tunnel.addDomain("two.example.com");
    for (const d of fake?.state.domains ?? []) d.state = "active";
    await tunnel.domains();
    await tunnel.release("usr_sam");
    expect(tunnel.activeDomains()).toEqual([]);
    await expect(tunnel.domains()).rejects.toMatchObject({ message: expect.stringMatching(/Pick a name/) });
  });

  it("forgets a removed domain even if the follow-up read fails and an old read completes", async () => {
    const { tunnel, fake, addon } = await build();
    const hostname = "portal.example.org";
    await tunnel.enable("usr_sam");
    await tunnel.addDomain(hostname);
    for (const domain of fake?.state.domains ?? []) domain.state = "active";
    const previous = await tunnel.domains();
    expect(tunnel.activeDomains()).toEqual([hostname]);

    const pending = Promise.withResolvers<typeof previous>();
    const reading = Promise.withResolvers<void>();
    vi.spyOn(addon, "tunnelDomains")
      .mockImplementationOnce(() => {
        reading.resolve();
        return pending.promise;
      })
      .mockRejectedValueOnce(new Error("The domain list could not be refreshed."));
    const read = tunnel.domains();
    await reading.promise;
    await expect(tunnel.removeDomain(hostname)).rejects.toThrow("The domain list could not be refreshed.");
    pending.resolve(previous);
    await read;
    expect(tunnel.activeDomains()).toEqual([]);
  });

  it("says an older add-on has no domains", async () => {
    const { tunnel, fake } = await build();
    await tunnel.enable("usr_sam");
    if (fake) fake.state.features = fake.state.features.filter((f) => f !== "tunnel-domains");
    await expect(tunnel.domains()).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/newer TurnPanel add-on/),
    });
  });

  it("says an older add-on can't pick a name", async () => {
    const { tunnel, fake } = await build();
    if (fake) fake.state.features = fake.state.features.filter((f) => f !== "tunnel-address");
    await expect(tunnel.checkName("ada-studio", "usr_sam")).rejects.toMatchObject({
      code: "unavailable",
      message: expect.stringMatching(/newer TurnPanel add-on/),
    });
  });

  it("suggests a name from the organization's", () => {
    expect(suggestName("Ada's Studio")).toBe("adas-studio");
    expect(suggestName("  Café Ñandú & Co.  ")).toBe("cafe-nandu-co");
    expect(suggestName("日本")).toBeNull();
    expect(suggestName("x")).toBeNull();
    expect(suggestName("a".repeat(80))).toBe("a".repeat(30));
  });

  it("names the proxy listener as the add-on expects", () => {
    expect(forwardOf("/srv/turnpanel-data/node/proxy.sock")).toBe("unix:/srv/turnpanel-data/node/proxy.sock");
    expect(forwardOf("127.0.0.1:7338")).toBe("tcp:127.0.0.1:7338");
    expect(forwardOf("C:\\ProgramData\\TurnPanel\\proxy.sock")).toBe(
      "unix:C:\\ProgramData\\TurnPanel\\proxy.sock",
    );
  });

  describe("decided by the server's configuration", () => {
    const licenceFile = "/etc/turnpanel/secrets/tunnel-licence";

    it("runs with tunnel = true and the licence file, fetching no licence and keeping none", async () => {
      const { tunnel, secrets, fake } = await build({
        disconnected: true,
        env: { TURNPANEL_TUNNEL: "true", TURNPANEL_TUNNEL_LICENCE_FILE: licenceFile },
        files: { [licenceFile]: "lic-cloud-example-9\n" },
      });
      await tunnel.reconcile();
      expect(tunnel.status()).toMatchObject({
        enabled: true,
        managed: true,
        available: true,
        state: "connected",
      });
      expect(fake?.calls("/v1/tunnel/start")[0]?.body).toMatchObject({ licence: "lic-cloud-example-9" });
      expect(fake?.calls("/v1/tunnel/licence")).toEqual([]);
      expect(secrets.reveal("tunnel.licence")).toBeUndefined();
      // A Cloud computer's name is the control plane's.
      expect(tunnel.status()).toMatchObject({ nameEditable: false });
      for (const change of [
        () => tunnel.claim("mine", "usr_sam"),
        () => tunnel.rename("mine", "usr_sam"),
        () => tunnel.release("usr_sam"),
      ]) {
        await expect(change()).rejects.toMatchObject({
          code: "forbidden",
          message: expect.stringMatching(/TurnPanel Cloud/),
        });
      }
    });

    it("keeps the address the tunnel connected with, not a name stored from before", async () => {
      const { tunnel } = await build({
        disconnected: true,
        env: { TURNPANEL_TUNNEL: "true", TURNPANEL_TUNNEL_LICENCE_FILE: licenceFile },
        files: { [licenceFile]: "lic-cloud-example-9" },
      });
      (tunnel as unknown as { save(c: { hostname: string }): void }).save({
        hostname: "given-up.tunnel.example.org",
      });
      await tunnel.reconcile();
      expect(tunnel.status()).toMatchObject({ state: "connected", address: "sam-studio.tunnel.example.org" });
      await tunnel.stop();
      expect(tunnel.status().address).toBe("sam-studio.tunnel.example.org");
    });

    it("refuses the switch while the configuration sets it", async () => {
      const { tunnel } = await build({ env: { TURNPANEL_TUNNEL: "true" } });
      await expect(tunnel.disable()).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("configuration"),
      });
      await expect(tunnel.enable("usr_sam")).rejects.toMatchObject({ code: "conflict" });
      const off = await build({ env: { TURNPANEL_TUNNEL: "false" } });
      await off.tunnel.reconcile();
      expect(off.tunnel.status()).toMatchObject({ enabled: false, managed: true, state: "off" });
      expect(off.fake?.calls("/v1/tunnel/start")).toEqual([]);
    });

    it("fetches the licence from the account when turned on without a licence file", async () => {
      const { tunnel, secrets, fake } = await build({ env: { TURNPANEL_TUNNEL: "on" } });
      await tunnel.reconcile();
      expect(fake?.calls("/v1/tunnel/licence")).toHaveLength(1);
      expect(secrets.reveal("tunnel.licence")).toBe("lic-example-123");
      expect(tunnel.status().state).toBe("connected");
    });

    it("says so when the licence file is missing", async () => {
      const { tunnel, fake } = await build({
        env: { TURNPANEL_TUNNEL: "true", TURNPANEL_TUNNEL_LICENCE_FILE: licenceFile },
      });
      await tunnel.reconcile();
      expect(tunnel.status()).toMatchObject({
        state: "error",
        lastError: expect.stringContaining("tunnel_licence_file"),
      });
      expect(fake?.calls("/v1/tunnel/start")).toEqual([]);
    });

    it("uses the licence file when an admin turns the tunnel on", async () => {
      const { tunnel, fake } = await build({
        disconnected: true,
        env: { TURNPANEL_TUNNEL_LICENCE_FILE: licenceFile },
        files: { [licenceFile]: "lic-cloud-example-9" },
      });
      const on = await tunnel.enable("usr_sam");
      expect(on).toMatchObject({ enabled: true, managed: false, state: "connected" });
      expect(fake?.calls("/v1/tunnel/licence")).toEqual([]);
    });
  });
});
