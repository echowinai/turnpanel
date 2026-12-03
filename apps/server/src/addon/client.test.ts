import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AddonClient, checkHello } from "./client.js";
import { type FakeAddon, fakeAddonClient, startFakeAddon } from "./testing/fake-addon.js";

let fake: FakeAddon | undefined;
let slow: Server | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
  await new Promise<void>((r) => (slow ? slow.close(() => r()) : r()));
  slow = undefined;
});

describe("the add-on client", () => {
  it("makes every call in the contract over the socket, with the control token and the account token", async () => {
    fake = await startFakeAddon();
    const c = fakeAddonClient(fake);
    const t = "acct-token-example-1";
    expect(await c.hello()).toMatchObject({ protocol: 1, features: expect.arrayContaining(["tunnel"]) });
    expect(await c.deviceStart({ clientName: "Acme" })).toMatchObject({ userCode: "ABCD-EFGH" });
    expect(await c.devicePoll({ deviceCode: "dev-code-1" })).toEqual({ status: "pending" });
    expect(await c.account(t)).toMatchObject({ email: "sam@example.org" });
    expect(await c.setHostedLimit(t, 900)).toEqual({ monthlyLimitCents: 900 });
    expect(await c.usage(t)).toMatchObject({ limitCents: 900 });
    expect((await c.hostedModels(t)).data[0]?.id).toBe("tp-large");
    const embed = await c.hostedEmbeddings(t, { model: "tp-embed", input: "hi" });
    expect(((await embed.json()) as { data: unknown[] }).data).toHaveLength(1);
    expect((await c.webSearch(t, { query: "frost", maxResults: 3 })).results).toHaveLength(1);
    expect(await c.tunnelLicence(t)).toMatchObject({ licence: "lic-example-123" });
    expect(await c.tunnelStart({ licence: "lic-example-123", forward: "unix:/tmp/p.sock" })).toEqual({
      ok: true,
    });
    expect((await c.tunnelStatus()).state).toBe("connected");
    expect(await c.tunnelStop()).toEqual({ ok: true });
    expect(await c.disconnect(t)).toEqual({ ok: true });
    expect(
      await c.telemetryEvents({
        installId: "i1",
        build: { version: "1", edition: "community", os: "linux", arch: "x64" },
        events: [],
      }),
    ).toEqual({ accepted: 0 });
    expect(await c.supportReport({ reportId: "rpt_x" }, t)).toEqual({ id: "TP-1234" });
    expect(fake.calls("/v1/support/reports")[0]?.account).toBe(t);
    expect(fake.requests.every((r) => r.authorized)).toBe(true);
    expect(fake.calls("/v1/account/usage")[0]?.account).toBe(t);
    expect(fake.calls("/v1/tunnel/status")[0]?.account).toBeUndefined();
  });

  it("passes event streams through as they arrive", async () => {
    fake = await startFakeAddon();
    const res = await fakeAddonClient(fake).hostedChat("acct-token-example-1", {
      model: "tp-large",
      stream: true,
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    // The first event is read before the fake has sent the rest: nothing waited for the whole answer.
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("hello ");
    expect(first).not.toContain("[DONE]");
    let rest = "";
    for (let r = await reader.read(); !r.done; r = await reader.read())
      rest += new TextDecoder().decode(r.value);
    expect(rest).toContain("[DONE]");
  });

  it("offers the licence's name to another licence and accepts one, keeping the tunnel service's reasons", async () => {
    fake = await startFakeAddon();
    const c = fakeAddonClient(fake);
    const target = "lic-example-target";
    const targetHash = createHash("sha256").update(target).digest("hex");
    const made = await c.tunnelTransferOffer("lic-example-123", {
      toLicenceKeyHash: targetHash,
      expiresInSeconds: 600,
    });
    expect(made.offer).toMatch(/^tpto1\./);
    expect(fake.calls("/v1/tunnel/transfer/offer")[0]?.body).toEqual({
      licence: "lic-example-123",
      toLicenceKeyHash: targetHash,
      expiresInSeconds: 600,
    });
    await expect(c.tunnelTransferAccept("lic-example-other", made.offer)).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "wrong_licence" },
    });
    expect(await c.tunnelTransferAccept(target, made.offer)).toEqual({
      endpoint: { subdomain: "sam-studio", hostname: "sam-studio.tunnel.example.org" },
      domains: [],
    });
    await expect(c.tunnelTransferAccept(target, made.offer)).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "offer_used" },
    });
    // The name left the fake's own licence, so it has nothing more to offer.
    await expect(c.tunnelTransferOffer("lic-example-123")).rejects.toMatchObject({
      details: { reason: "no_tunnel" },
    });
  });

  it("maps the add-on's errors to api.md's codes in its own words", async () => {
    fake = await startFakeAddon({ state: { licence: null } });
    const c = fakeAddonClient(fake);
    await expect(c.account("not-a-token")).rejects.toMatchObject({
      code: "conflict",
      details: { addonCode: "account_required" },
    });
    await expect(c.tunnelLicence("acct-token-example-1")).rejects.toMatchObject({
      code: "unavailable",
      message: "TurnPanel's licence service answered 503.",
    });
    await expect(c.tunnelClaim("not-the-licence", "studio")).rejects.toMatchObject({ code: "forbidden" });
    await expect(c.setHostedLimit("acct-token-example-1", -1)).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(c.marketplace("extensions/none/latest/package")).rejects.toMatchObject({
      code: "not_found",
    });
    fake.state.searchLimitedUntil = "2026-10-27T00:00:00Z";
    await expect(c.webSearch("acct-token-example-1", { query: "x", maxResults: 1 })).rejects.toMatchObject({
      code: "rate_limited",
      details: { resetAtUtc: "2026-10-27T00:00:00Z" },
    });
  });

  it("refuses calls the running add-on doesn't offer, and says why there is none", async () => {
    fake = await startFakeAddon({ state: { features: ["account"] } });
    const c = fakeAddonClient(fake);
    expect(c.has("tunnel")).toBe(false);
    await expect(c.tunnelStatus()).rejects.toMatchObject({ code: "unavailable" });
    expect(fake.calls("/v1/tunnel/status")).toEqual([]);
    await expect(fakeAddonClient(undefined).usage("x")).rejects.toMatchObject({
      message: expect.stringContaining("This needs the TurnPanel add-on"),
    });
  });

  it("works over loopback TCP, as on Windows", async () => {
    fake = await startFakeAddon({ tcp: true });
    expect(fake.endpoint.port).toBeGreaterThan(0);
    expect((await fakeAddonClient(fake).tunnelStatus()).state).toBe("off");
  });

  it("gives up on a call that takes too long, and says the add-on isn't answering when it's gone", async () => {
    slow = createServer(() => undefined);
    await new Promise<void>((r) => slow?.listen(0, "127.0.0.1", r));
    const port = (slow.address() as AddressInfo).port;
    const target = (p: number) => ({
      endpoint: { host: "127.0.0.1", port: p, token: "t" },
      hello: { name: "a", version: "1", protocol: 1, features: ["account" as const] },
      begin: () => () => undefined,
    });
    const missing = () => new Error("none") as never;
    const c = new AddonClient({
      target: () => target(port),
      presence: () => "present",
      missing,
      timeoutMs: 100,
    });
    await expect(c.usage("x")).rejects.toMatchObject({ code: "unavailable", message: /took too long/ });
    slow.closeAllConnections();
    const gone = new AddonClient({ target: () => target(1), presence: () => "present", missing });
    await expect(gone.usage("x")).rejects.toMatchObject({ code: "unavailable", message: /isn't answering/ });
  });

  it("checks the protocol and keeps only features it knows", () => {
    expect(() => checkHello({ protocol: 2 })).toThrow(/protocol 2/);
    expect(
      checkHello({
        protocol: 1,
        name: "turnpanel-addon",
        version: "1.2.0",
        features: ["web", "teleport"] as never,
      }),
    ).toEqual({ name: "turnpanel-addon", version: "1.2.0", protocol: 1, features: ["web"] });
  });
});
