import { randomBytes } from "node:crypto";
import { accountTools } from "@turnpanel/api";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "../addon/testing/fake-addon.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { Database } from "../storage/database.js";
import { ACCOUNT_TOKEN_SECRET, AccountConnection } from "./account-connection.js";

let fake: FakeAddon | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

async function build(
  opts: { airGap?: boolean; noAddon?: boolean; tokenFile?: Record<string, string | undefined> } = {},
) {
  fake = opts.noAddon ? undefined : await startFakeAddon();
  const cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into workspace (id, name, created_at) values ('wks_one', 'Acme Studio', '2026-10-01T00:00:00Z')",
  );
  const secrets = new WorkspaceSecrets(cluster, randomBytes(32));
  const clock = { ms: Date.parse("2026-10-25T12:00:00Z") };
  const account = new AccountConnection({
    cluster,
    workspaceSecrets: secrets,
    config: () =>
      loadServerConfig({
        env: {
          TURNPANEL_DATA_DIR: "/tmp/x",
          ...(opts.airGap ? { TURNPANEL_AIR_GAP: "on" } : {}),
          ...(opts.tokenFile
            ? { TURNPANEL_ACCOUNT_DEVICE_TOKEN_FILE: "/etc/turnpanel/secrets/account-token" }
            : {}),
        },
        platform: "darwin",
        home: "/tmp/x",
      }),
    addon: fakeAddonClient(fake),
    clock: () => new Date(clock.ms),
    readFile: (path) => {
      const value = opts.tokenFile?.[path];
      if (value === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return value;
    },
  });
  return { account, secrets, clock, cluster, fake };
}

async function connected() {
  const b = await build();
  const a = await b.account.startConnect("usr_sam");
  (b.fake as FakeAddon).state.device = "connected";
  await b.account.pollConnect(a.attemptId, "usr_sam");
  return b;
}

describe("the account connection", () => {
  it("starts disconnected, with every feature off for the same reason", async () => {
    const { account } = await build();
    expect(account.info).toMatchObject({
      connected: false,
      addon: { available: true, reason: null },
      features: { hostedModels: { available: false, reason: "not_connected" } },
    });
    expect(account.webSearch()).toEqual({ available: false, reason: "not_connected" });
  });

  it("connects with the device flow through the add-on, keeps the token as an organization secret, and reads the account", async () => {
    const { account, secrets, fake } = await build();
    const f = fake as FakeAddon;
    const started = await account.startConnect("usr_sam");
    expect(started).toMatchObject({ status: "pending", userCode: "ABCD-EFGH", interval: 5 });
    expect(f.calls("/v1/account/device/start")[0]?.body).toEqual({ clientName: "Acme Studio" });
    expect(await account.pollConnect(started.attemptId, "usr_sam")).toMatchObject({ status: "pending" });
    f.state.device = "connected";
    const done = await account.pollConnect(started.attemptId, "usr_sam");
    expect(done).toMatchObject({
      status: "connected",
      account: { connected: true, email: "sam@example.org", plan: "pro" },
    });
    expect(secrets.reveal(ACCOUNT_TOKEN_SECRET)).toBe("acct-token-example-1");
    expect(secrets.get(ACCOUNT_TOKEN_SECRET)?.binding).toEqual({ mode: "broker" });
    // The account readout went with the token, in the header the protocol names.
    expect(f.calls("/v1/account")[0]?.account).toBe("acct-token-example-1");
    expect(await account.hostedModels()).toEqual({ available: true });
    expect(account.info.features.telemetryLink).toEqual({ available: false, reason: "not_configured" });
    expect(account.webSearch()).toMatchObject({ available: true, allowance: { usedPct: 10 } });
    expect(await account.deviceToken()).toBe("acct-token-example-1");
  });

  it("passes a safe remote-access purchase link to the workspace and refuses unsafe links", async () => {
    const { account, fake } = await build();
    const f = fake as FakeAddon;
    f.state.account.features.tunnel = {
      available: false,
      reason: "subscription_required",
      purchaseUrl: "https://account.example.org/account/plan",
    };
    const started = await account.startConnect("usr_sam");
    f.state.device = "connected";
    await account.pollConnect(started.attemptId, "usr_sam");
    expect(account.info.features.tunnel).toMatchObject({
      purchaseUrl: "https://account.example.org/account/plan",
    });
    f.state.account.features.tunnel.purchaseUrl = "javascript:alert(1)";
    await account.refresh();
    expect(account.info.features.tunnel.purchaseUrl).toBeUndefined();
  });

  it("stores the readout's pages with the connection, and none from an add-on that gives none", async () => {
    const b = await build();
    (b.fake as FakeAddon).state.account.links = {
      account: "https://turnpanel.example/account",
      computer: null,
    };
    const a = await b.account.startConnect("usr_sam");
    (b.fake as FakeAddon).state.device = "connected";
    await b.account.pollConnect(a.attemptId, "usr_sam");
    expect(b.account.pages).toEqual({
      account: "https://turnpanel.example/account",
      computer: null,
      accountUserId: "tpu_sam_1",
    });
    delete (b.fake as FakeAddon).state.account.links;
    await b.account.refresh();
    expect(b.account.pages.account).toBeNull();
  });

  it("slows down when asked, and ends a denied or expired attempt", async () => {
    const { account, fake, clock } = await build();
    const f = fake as FakeAddon;
    const a = await account.startConnect("usr_sam");
    await expect(account.pollConnect(a.attemptId, "usr_priya")).rejects.toMatchObject({ code: "not_found" });
    f.state.device = "slow_down";
    expect(await account.pollConnect(a.attemptId, "usr_sam")).toMatchObject({ interval: 10 });
    f.state.device = "denied";
    expect(await account.pollConnect(a.attemptId, "usr_sam")).toEqual({ status: "denied" });
    f.state.device = "pending";
    const b = await account.startConnect("usr_sam");
    clock.ms += 11 * 60_000;
    expect(await account.pollConnect(b.attemptId, "usr_sam")).toEqual({ status: "expired" });
  });

  it("keeps the last readout for 24 hours when TurnPanel can't be reached, then reports unreachable", async () => {
    const { account, fake, clock } = await connected();
    (fake as FakeAddon).state.servicesDown = true;
    clock.ms += 10 * 60_000;
    const refreshed = await account.refresh();
    expect(refreshed).toMatchObject({ stale: true, features: { hostedModels: { available: true } } });
    clock.ms += 25 * 3600_000;
    expect(account.info.features.hostedModels).toEqual({ available: false, reason: "unreachable" });
  });

  it("asks to connect again when the token stops working", async () => {
    const { account, fake } = await connected();
    (fake as FakeAddon).state.revoked.push("acct-token-example-1");
    const after = await account.refresh();
    expect(after.features.hostedModels).toEqual({ available: false, reason: "reconnect_needed" });
    expect(after.stale).toBe(false);
  });

  it("sets the hosted-model spend limit and reads this month's usage", async () => {
    const { account, fake } = await connected();
    expect(await account.setHostedLimit(2500)).toEqual({ monthlyLimitCents: 2500 });
    expect((fake as FakeAddon).state.hostedLimitCents).toBe(2500);
    expect(await account.usage()).toMatchObject({ period: "2026-10", spentCents: 120, limitCents: 2500 });
  });

  it("revokes the token through the add-on, stops every feature and deletes the token when disconnected", async () => {
    const { account, secrets, fake } = await connected();
    await account.disconnect();
    expect((fake as FakeAddon).state.revoked).toEqual(["acct-token-example-1"]);
    expect(account.info.connected).toBe(false);
    expect(secrets.get(ACCOUNT_TOKEN_SECRET)).toBeUndefined();
    expect(await account.deviceToken()).toBeUndefined();
  });

  it("deletes the token even when the add-on can't revoke it", async () => {
    const { account, secrets, fake } = await connected();
    (fake as FakeAddon).state.servicesDown = true;
    await account.disconnect();
    expect(secrets.get(ACCOUNT_TOKEN_SECRET)).toBeUndefined();
  });

  it("makes no call in air-gapped mode", async () => {
    const { account, fake } = await build({ airGap: true });
    await expect(account.startConnect("usr_sam")).rejects.toMatchObject({ code: "unavailable_in_air_gap" });
    expect(account.info.features.hostedModels.reason).toBe("air_gap");
    expect(fake?.requests).toEqual([]);
  });

  it("says plainly that it needs the add-on when there is none", async () => {
    const { account } = await build({ noAddon: true });
    expect(account.info).toMatchObject({
      addon: { available: false, reason: accountTools.ADDON_MISSING },
      features: { hostedModels: { available: false, reason: "addon_missing" } },
    });
    await expect(account.startConnect("usr_sam")).rejects.toMatchObject({
      code: "unavailable",
      message: accountTools.ADDON_MISSING,
    });
  });

  describe("with the token given as a file (account_device_token_file)", () => {
    const file = "/etc/turnpanel/secrets/account-token";

    it("is connected by the file, reads the account with its token, and keeps nothing in the directory", async () => {
      const { account, secrets, cluster, fake } = await build({
        tokenFile: { [file]: "acct-token-example-1\n" },
      });
      expect(account.info).toMatchObject({ connected: true, managed: true, email: null });
      expect(await account.deviceToken()).toBe("acct-token-example-1");
      const info = await account.refresh();
      expect(info).toMatchObject({ connected: true, managed: true, email: "sam@example.org", plan: "pro" });
      expect(await account.hostedModels()).toEqual({ available: true });
      expect((fake as FakeAddon).calls("/v1/account")[0]?.account).toBe("acct-token-example-1");
      expect(secrets.get(ACCOUNT_TOKEN_SECRET)).toBeUndefined();
      expect(cluster.get("select 1 as x from account_connection")).toBeUndefined();
    });

    it("keeps the readout's pages on TurnPanel's website, with the account they belong to", async () => {
      const { account, fake } = await build({ tokenFile: { [file]: "acct-token-example-1\n" } });
      expect(account.pages).toEqual({ account: null, computer: null, accountUserId: null });
      (fake as FakeAddon).state.account.links = {
        account: "https://turnpanel.example/account",
        computer: "https://turnpanel.example/account/computers/cmp_fictional",
      };
      await account.refresh();
      expect(account.pages).toEqual({
        account: "https://turnpanel.example/account",
        computer: "https://turnpanel.example/account/computers/cmp_fictional",
        accountUserId: "tpu_sam_1",
      });
    });

    it("refuses Connect and Disconnect, since the configuration decides", async () => {
      const { account, fake } = await build({ tokenFile: { [file]: "acct-token-example-1" } });
      await expect(account.startConnect("usr_sam")).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("account_device_token_file"),
      });
      await expect(account.disconnect()).rejects.toMatchObject({ code: "conflict" });
      expect((fake as FakeAddon).calls("/v1/account/disconnect")).toEqual([]);
      expect(await account.deviceToken()).toBe("acct-token-example-1");
    });

    it("is not connected while the file is missing, and the configuration's file wins over a stored token", async () => {
      const missing = await build({ tokenFile: {} });
      expect(missing.account.info).toMatchObject({ connected: false, managed: true });
      expect(await missing.account.deviceToken()).toBeUndefined();

      const b = await build({ tokenFile: { [file]: "acct-token-from-file" } });
      b.secrets.put({ name: ACCOUNT_TOKEN_SECRET, value: "acct-token-stored", by: "usr_sam" });
      expect(await b.account.deviceToken()).toBe("acct-token-from-file");
    });

    it("marks a token the account service refuses as needing a reconnect", async () => {
      const { account } = await build({ tokenFile: { [file]: "acct-token-revoked" } });
      const info = await account.refresh();
      expect(info.connected).toBe(true);
      expect(info.features.hostedModels).toEqual({ available: false, reason: "reconnect_needed" });
    });
  });
});
