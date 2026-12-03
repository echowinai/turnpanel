import { randomBytes } from "node:crypto";
import { loadServerConfig, type ServerConfig } from "@turnpanel/config";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountConnection } from "../account/account-connection.js";
import { type FakeAddon, fakeAddonClient, signInCode, startFakeAddon } from "../addon/testing/fake-addon.js";
import type { AppEnv } from "../http/app.js";
import { requestOrigin } from "../http/origin.js";
import { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import { CredentialResolver, TokenIssuer } from "./credentials.js";
import { Harness, PRIYA, SAM } from "./harness.js";
import { FailureTracker } from "./lockout.js";
import {
  acceptInvitation,
  createInvitation,
  createOwner,
  previewInvitation,
  removePerson,
} from "./people.js";
import { hashSessionToken } from "./session-hash.js";
import {
  linkConnectingAdmin,
  linkTurnpanel,
  personLinkedTo,
  turnpanelLinkOf,
  unlinkTurnpanel,
} from "./turnpanel-link.js";
import { mountTurnpanelSignIn } from "./turnpanel-signin.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const FRONT = "https://panel.example.org";
const CALLBACK = `${FRONT}/api/sign-in/turnpanel/callback`;
/** This computer's own server, as the desktop app opens it. */
const LOCAL = "http://127.0.0.1:7337";
const SAM_ACCOUNT = { userId: "tpu_sam_1", email: "sam@example.org", name: "Sam Rivera" };
const PRIYA_ACCOUNT = { userId: "tpu_priya_2", email: "priya@example.org", name: "Priya Shah" };

let fake: FakeAddon | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

interface ReqOptions {
  cookie?: string;
  base?: string;
  host?: string;
  remote?: string;
  listener?: "direct" | "proxy" | "internal";
  ua?: string;
}

async function build(opts: { noAddon?: boolean } = {}) {
  const h = new Harness();
  h.db.run(
    "insert into workspace (id, name, created_at) values ('wks_one', 'Acme Studio', '2026-10-01T00:00:00Z')",
  );
  const owner = (await createOwner(h.ctx, SAM)).personId;
  fake = opts.noAddon ? undefined : await startFakeAddon();
  const addon = fakeAddonClient(fake);
  const config: ServerConfig = loadServerConfig({
    env: { TURNPANEL_DATA_DIR: "/tmp/x" },
    platform: "darwin",
    home: "/tmp/x",
  });
  const account = new AccountConnection({
    cluster: h.db,
    workspaceSecrets: new WorkspaceSecrets(h.db, randomBytes(32)),
    config: () => config,
    addon,
  });
  account.useConnectedHook(({ by, userId, email }) => {
    if (userId) linkConnectingAdmin(h.ctx, { personId: by, account: { userId, email, name: email } });
  });
  const resolver = new CredentialResolver({
    auth: h.auth,
    db: h.db,
    tokens: new TokenIssuer(new Uint8Array(32).fill(7)),
    now: () => h.now,
  });
  const failures = new FailureTracker();
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const o = requestOrigin(c.env.listener, c.env.remoteAddress, c.req.raw.headers, []);
    const where = { origin: o.origin, ip: o.ip, userAgent: c.req.header("user-agent") };
    c.set("origin", where);
    c.set("principal", await resolver.authenticate(c.req.raw.headers, where));
    await next();
  });
  mountTurnpanelSignIn(app, {
    ctx: h.ctx,
    addon,
    account,
    config: () => config,
    trustedOrigins: () => [FRONT, "http://192.168.1.10:7337", LOCAL],
    key: randomBytes(32),
    workspaceName: () => "Acme Studio",
    failures,
    now: () => h.now,
  });
  app.get("/api/whoami", (c) => c.json({ personId: c.get("principal")?.personId ?? null }));
  app.onError((err) => {
    const e = err as { status?: number; code?: string; message: string };
    return Response.json({ code: e.code, message: e.message }, { status: e.status ?? 500 });
  });

  const req = (path: string, o: ReqOptions = {}) => {
    const headers = new Headers({ "user-agent": o.ua ?? UA });
    if (o.cookie) headers.set("cookie", o.cookie);
    if (o.host) headers.set("host", o.host);
    return app.request(
      `${o.base ?? FRONT}${path}`,
      { headers },
      { listener: o.listener ?? "direct", remoteAddress: o.remote ?? "192.168.1.9" },
    );
  };
  const connect = async (by: string) => {
    const a = await account.startConnect(by);
    (fake as FakeAddon).state.device = "connected";
    await account.pollConnect(a.attemptId, by);
  };
  const sessionCookie = async (e: { email: string; password: string }) =>
    Harness.cookieOf(await h.signIn(e.email, e.password, { userAgent: UA }));
  const invite = async () => {
    const inv = createInvitation(h.ctx, { by: h.asPerson(owner), email: PRIYA.email, role: "member" });
    return (await acceptInvitation(h.ctx, { token: inv.token, name: PRIYA.name, password: PRIYA.password }))
      .personId;
  };
  return { h, owner, config, account, failures, req, connect, sessionCookie, invite };
}

type Rig = Awaited<ReturnType<typeof build>>;
let r: Rig;

afterEach(() => r?.h.close());

const pendingCookieOf = (res: Response): string => {
  const set = res.headers.getSetCookie().find((c) => c.startsWith("tp_turnpanel_signin="));
  if (!set) throw new Error("no sign-in cookie was set");
  return (set.split(";")[0] as string).trim();
};
const latestRequest = () => Object.keys((fake as FakeAddon).state.signInRequests).at(-1) as string;

/** Plays the person approving on TurnPanel's site: start, then the callback with the code the site would send. */
async function begin(rig: Rig, query: string, o: ReqOptions = {}) {
  const res = await rig.req(`/api/sign-in/turnpanel/start?${query}`, o);
  return { res, pending: res.status === 302 ? pendingCookieOf(res) : "", requestId: latestRequest() };
}
const joinCookies = (...c: (string | undefined)[]) => c.filter(Boolean).join("; ");

describe("sign-in methods", () => {
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
  });

  const methods = async () =>
    (await (await r.req("/api/sign-in/methods")).json()) as {
      turnpanel: boolean;
      personal: boolean;
      password: boolean;
    };

  it("offers TurnPanel when connected, the add-on has signin and the setting is on", async () => {
    expect(await methods()).toMatchObject({
      turnpanel: true,
      password: true,
    });
  });

  it("needs no session", async () => {
    expect((await r.req("/api/sign-in/methods")).status).toBe(200);
  });

  it("is not offered from inside a space", async () => {
    expect((await r.req("/api/sign-in/methods", { listener: "internal" })).status).toBe(404);
  });

  it("is off when an admin turned the setting off", async () => {
    r.config.values.signInWithTurnpanel = false;
    expect(await methods()).toMatchObject({ turnpanel: false });
  });

  it("is off in air-gapped mode", async () => {
    r.config.values.airGap = true;
    expect(await methods()).toMatchObject({ turnpanel: false });
  });

  it("is off when the add-on doesn't list signin", async () => {
    (fake as FakeAddon).state.features = ["account"];
    expect(await methods()).toMatchObject({ turnpanel: false });
  });

  it("is off when the organization isn't connected", async () => {
    await r.account.disconnect();
    expect(await methods()).toMatchObject({ turnpanel: false });
  });
});

describe("sign-in methods without an add-on", () => {
  it("is off in a build with no add-on", async () => {
    r = await build({ noAddon: true });
    expect(await (await r.req("/api/sign-in/methods")).json()).toMatchObject({ turnpanel: false });
  });
});

describe("starting", () => {
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
  });

  it("sends the browser to TurnPanel's service with a PKCE request and a sealed cookie", async () => {
    const { res, pending, requestId } = await begin(r, "purpose=signin&next=/jobs");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`https://account.example.org/authorize?request=${requestId}`);
    const asked = (fake as FakeAddon).state.signInRequests[requestId];
    expect(asked).toMatchObject({ returnTo: CALLBACK, purpose: "signin", workspaceName: "Acme Studio" });
    expect(asked?.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const set = res.headers.getSetCookie().find((c) => c.startsWith("tp_turnpanel_signin=")) as string;
    expect(set).toContain("Path=/api/sign-in/turnpanel");
    expect(set).toContain("Max-Age=600");
    expect(set).toContain("HttpOnly");
    expect(set).toContain("SameSite=Lax");
    expect(set).toContain("Secure");
    // Sealed: neither the request id nor the verifier is readable in it.
    expect(pending).not.toContain(requestId);
    expect(r.h.audit.actions()).toContain("turnpanel_signin.started");
  });

  it("leaves Secure off on plain HTTP", async () => {
    const res = await r.req("/api/sign-in/turnpanel/start", { base: "http://192.168.1.10:7337" });
    expect(res.status).toBe(302);
    const set = res.headers.getSetCookie().find((c) => c.startsWith("tp_turnpanel_signin=")) as string;
    expect(set).not.toContain("Secure");
    expect((fake as FakeAddon).state.signInRequests[latestRequest()]?.returnTo).toBe(
      "http://192.168.1.10:7337/api/sign-in/turnpanel/callback",
    );
  });

  it("is refused from inside a space", async () => {
    const res = await r.req("/api/sign-in/turnpanel/start", { listener: "internal" });
    expect(res.status).toBe(404);
    expect(Object.keys((fake as FakeAddon).state.signInRequests)).toHaveLength(0);
  });

  it("is refused for an address that isn't one of the organization's own, whatever the Host header says", async () => {
    const res = await r.req("/api/sign-in/turnpanel/start", { host: "evil.example.net" });
    expect(res.status).toBe(403);
    expect(Object.keys((fake as FakeAddon).state.signInRequests)).toHaveLength(0);
  });

  it("refuses a next that isn't a path on this site", async () => {
    for (const next of ["//evil.example.net", "https://evil.example.net/", "/\\evil.example.net", "jobs"]) {
      const res = await r.req(`/api/sign-in/turnpanel/start?next=${encodeURIComponent(next)}`);
      expect(res.status, next).toBe(400);
    }
  });

  it("refuses a link without a session", async () => {
    const res = await r.req("/api/sign-in/turnpanel/start?purpose=link");
    expect(res.status).toBe(401);
  });

  it("refuses an unknown purpose", async () => {
    expect((await r.req("/api/sign-in/turnpanel/start?purpose=admin")).status).toBe(400);
  });

  it("is refused when it isn't available", async () => {
    r.config.values.signInWithTurnpanel = false;
    expect((await r.req("/api/sign-in/turnpanel/start")).status).toBe(503);
  });

  it("is rate-limited per client address", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await r.req("/api/sign-in/turnpanel/start", { remote: "192.168.1.50" })).status).toBe(302);
    }
    expect((await r.req("/api/sign-in/turnpanel/start", { remote: "192.168.1.50" })).status).toBe(429);
    // Another address is unaffected.
    expect((await r.req("/api/sign-in/turnpanel/start", { remote: "192.168.1.51" })).status).toBe(302);
  });

  it("goes back to the sign-in page when TurnPanel's service can't be reached", async () => {
    (fake as FakeAddon).state.servicesDown = true;
    const res = await r.req("/api/sign-in/turnpanel/start");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=unreachable");
    expect(res.headers.getSetCookie()).toEqual([]);
  });
});

describe("the callback", () => {
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
  });

  const callback = (requestId: string, pending: string, o: ReqOptions & { query?: string } = {}) =>
    r.req(
      `/api/sign-in/turnpanel/callback?${o.query ?? `request=${requestId}&code=${signInCode(requestId)}`}`,
      { ...o, cookie: joinCookies(pending, o.cookie) },
    );
  const clears = (res: Response) =>
    res.headers.getSetCookie().some((c) => c.startsWith("tp_turnpanel_signin=;") && c.includes("Max-Age=0"));

  it("refuses a callback with no cookie", async () => {
    const res = await r.req("/api/sign-in/turnpanel/callback?request=sir_1&code=x");
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=expired");
  });

  it("refuses a cookie that names another request, and clears it", async () => {
    const { pending } = await begin(r, "purpose=signin");
    const res = await callback("sir_other", pending);
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=expired");
    expect(clears(res)).toBe(true);
    expect(res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
  });

  it("refuses a cookie that was changed", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    const res = await callback(requestId, `${pending.slice(0, -4)}AAAA`);
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=expired");
  });

  it("refuses a cookie that has expired", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    r.h.now = new Date(r.h.now.getTime() + 11 * 60_000);
    expect((await callback(requestId, pending)).headers.get("location")).toBe(
      "/sign-in?turnpanel_error=expired",
    );
  });

  it("says so when the person cancelled on TurnPanel's site", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    const res = await callback(requestId, pending, { query: `request=${requestId}&error=denied` });
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=denied");
    expect(clears(res)).toBe(true);
    expect((fake as FakeAddon).calls("/v1/account/signin/redeem")).toHaveLength(0);
  });

  it("refuses a code the service won't redeem, once, and counts it against the address", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    const res = await callback(requestId, pending, { query: `request=${requestId}&code=wrong` });
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=failed");
    expect(clears(res)).toBe(true);
    expect(r.h.audit.events.at(-1)).toMatchObject({
      action: "turnpanel_signin.refused",
      reason: "redeem_forbidden",
    });
  });

  it("locks the address out after repeated refused codes", async () => {
    for (let i = 0; i < 6; i++) {
      const { pending, requestId } = await begin(r, "purpose=signin");
      await callback(requestId, pending, { query: `request=${requestId}&code=wrong` });
    }
    const next = await r.req("/api/sign-in/turnpanel/start");
    expect(next.status).toBe(429);
  });

  it("goes back to sign-in with a plain reason when the account isn't linked to anyone", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    (fake as FakeAddon).state.signInUser = PRIYA_ACCOUNT;
    const res = await callback(requestId, pending);
    expect(res.headers.get("location")).toBe("/sign-in?turnpanel_error=not_linked");
    expect(res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
    expect(r.h.audit.events.at(-1)).toMatchObject({
      action: "session.sign_in_failed",
      reason: "turnpanel_not_linked",
    });
    expect(r.h.db.all(`select 1 from "session"`)).toHaveLength(0);
  });

  it("never signs anyone in by matching an email address", async () => {
    // Priya has an account here and on TurnPanel under the same email, but nothing links the two.
    await r.invite();
    (fake as FakeAddon).state.signInUser = PRIYA_ACCOUNT;
    const { pending, requestId } = await begin(r, "purpose=signin");
    expect((await callback(requestId, pending)).headers.get("location")).toBe(
      "/sign-in?turnpanel_error=not_linked",
    );
    expect(r.h.db.all(`select 1 from "session"`)).toHaveLength(0);
  });

  it("signs a linked person in with a normal session, from outside too", async () => {
    // The owner was linked when they connected the account.
    expect(personLinkedTo(r.h.ctx, SAM_ACCOUNT.userId)).toBe(r.owner);
    const { pending, requestId } = await begin(r, "purpose=signin&next=/jobs", { remote: "203.0.113.7" });
    const res = await callback(requestId, pending, { remote: "203.0.113.7" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/jobs");
    expect(clears(res)).toBe(true);
    const cookie = Harness.cookieOf(res);

    // The cookie works on an authenticated route, from the same kind of client.
    const who = await r.req("/api/whoami", { cookie, remote: "203.0.113.7" });
    expect(await who.json()).toEqual({ personId: r.owner });
    // A non-browser client can't use it (the session is bound to the client kind).
    expect(await (await r.req("/api/whoami", { cookie, ua: "curl/8.4.0" })).json()).toEqual({
      personId: null,
    });

    // The session is the same sort a password sign-in makes: stored hashed, with the browser's user agent.
    const row = r.h.db.get<{ token: string; userAgent: string; userId: string }>(
      `select token, "userAgent", "userId" from "session"`,
    );
    expect(row?.userId).toBe(r.owner);
    expect(row?.userAgent).toBe(UA);
    expect(row?.token).toBe(hashSessionToken(Harness.tokenOf(cookie)));
    expect(r.h.audit.actions()).toContain("session.sign_in");
  });

  it("refuses the same code twice", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    expect((await callback(requestId, pending)).status).toBe(302);
    const again = await callback(requestId, pending);
    expect(again.headers.get("location")).toBe("/sign-in?turnpanel_error=failed");
    expect(r.h.db.all(`select 1 from "session"`)).toHaveLength(1);
  });

  it("doesn't sign in a removed person", async () => {
    const priya = await r.invite();
    unlinkTurnpanel(r.h.ctx, { personId: r.owner, actor: { type: "person", id: r.owner } });
    linkTurnpanel(r.h.ctx, {
      personId: priya,
      account: SAM_ACCOUNT,
      actor: { type: "person", id: priya },
      how: "profile",
    });
    removePerson(r.h.ctx, { by: r.h.asPerson(r.owner), personId: priya });
    const { pending, requestId } = await begin(r, "purpose=signin");
    expect((await callback(requestId, pending)).headers.get("location")).toBe(
      "/sign-in?turnpanel_error=not_linked",
    );
  });

  it("is off when the setting was turned off during the round trip", async () => {
    const { pending, requestId } = await begin(r, "purpose=signin");
    r.config.values.signInWithTurnpanel = false;
    expect((await callback(requestId, pending)).headers.get("location")).toBe(
      "/sign-in?turnpanel_error=unavailable",
    );
  });
});

describe("linking from a profile", () => {
  let priya: string;
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
    priya = await r.invite();
  });

  const link = async (cookie: string, user = PRIYA_ACCOUNT, callbackCookie = cookie) => {
    (fake as FakeAddon).state.signInUser = user;
    const started = await begin(r, "purpose=link", { cookie });
    expect(started.res.status).toBe(302);
    return r.req(
      `/api/sign-in/turnpanel/callback?request=${started.requestId}&code=${signInCode(started.requestId)}`,
      { cookie: joinCookies(callbackCookie, started.pending) },
    );
  };

  it("links the account to the person who started it and goes back to their profile", async () => {
    const cookie = await r.sessionCookie(PRIYA);
    const res = await link(cookie);
    expect(res.headers.get("location")).toBe(`/people/${priya}`);
    expect(turnpanelLinkOf(r.h.ctx, priya)).toMatchObject({ linked: true, email: "priya@example.org" });
    expect(personLinkedTo(r.h.ctx, PRIYA_ACCOUNT.userId)).toBe(priya);
    expect(r.h.audit.actions()).toContain("turnpanel_account.linked");
    // A link signs nobody in: no new session.
    expect(res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
  });

  it("refuses an account that is linked to someone else, and changes nothing", async () => {
    const cookie = await r.sessionCookie(PRIYA);
    const res = await link(cookie, SAM_ACCOUNT);
    expect(res.headers.get("location")).toBe(`/people/${priya}?turnpanel_error=already_linked`);
    expect(turnpanelLinkOf(r.h.ctx, priya).linked).toBe(false);
    expect(personLinkedTo(r.h.ctx, SAM_ACCOUNT.userId)).toBe(r.owner);
  });

  it("refuses when the session at the callback is another person's", async () => {
    const priyaCookie = await r.sessionCookie(PRIYA);
    const samCookie = await r.sessionCookie(SAM);
    const res = await link(priyaCookie, PRIYA_ACCOUNT, samCookie);
    expect(res.headers.get("location")).toBe(`/people/${priya}?turnpanel_error=session_changed`);
    expect(turnpanelLinkOf(r.h.ctx, priya).linked).toBe(false);
    expect(turnpanelLinkOf(r.h.ctx, r.owner).email).toBe("sam@example.org");
  });

  it("refuses when there is no session at the callback", async () => {
    const cookie = await r.sessionCookie(PRIYA);
    const res = await link(cookie, PRIYA_ACCOUNT, "");
    expect(res.headers.get("location")).toContain("turnpanel_error=session_changed");
    expect(turnpanelLinkOf(r.h.ctx, priya).linked).toBe(false);
  });

  it("lets someone with a link sign in with it afterwards", async () => {
    await link(await r.sessionCookie(PRIYA));
    (fake as FakeAddon).state.signInUser = PRIYA_ACCOUNT;
    const { pending, requestId } = await begin(r, "purpose=signin");
    const res = await r.req(
      `/api/sign-in/turnpanel/callback?request=${requestId}&code=${signInCode(requestId)}`,
      { cookie: pending },
    );
    const who = await r.req("/api/whoami", { cookie: Harness.cookieOf(res) });
    expect(await who.json()).toEqual({ personId: priya });
  });
});

describe("linked accounts", () => {
  beforeEach(async () => {
    r = await build();
  });

  it("links the admin who connects the account", async () => {
    await r.connect(r.owner);
    expect(turnpanelLinkOf(r.h.ctx, r.owner)).toMatchObject({ linked: true, email: "sam@example.org" });
    expect(r.h.audit.events.find((e) => e.action === "turnpanel_account.linked")?.details).toMatchObject({
      how: "connect",
    });
  });

  it("skips quietly, with a note, when the account is already linked to someone else", async () => {
    const priya = await r.invite();
    linkTurnpanel(r.h.ctx, {
      personId: priya,
      account: SAM_ACCOUNT,
      actor: { type: "person", id: priya },
      how: "profile",
    });
    await r.connect(r.owner);
    expect(turnpanelLinkOf(r.h.ctx, r.owner).linked).toBe(false);
    expect(personLinkedTo(r.h.ctx, SAM_ACCOUNT.userId)).toBe(priya);
    expect(r.h.audit.events.at(-1)).toMatchObject({
      action: "turnpanel_account.link_skipped",
      details: { reason: "linked_elsewhere" },
    });
  });

  it("keeps links when the account is disconnected", async () => {
    await r.connect(r.owner);
    await r.account.disconnect();
    expect(turnpanelLinkOf(r.h.ctx, r.owner).linked).toBe(true);
  });

  it("links an account to one person and a person to one account", async () => {
    const priya = await r.invite();
    const actor = { type: "person" as const, id: priya };
    linkTurnpanel(r.h.ctx, { personId: priya, account: PRIYA_ACCOUNT, actor, how: "profile" });
    expect(() =>
      linkTurnpanel(r.h.ctx, { personId: r.owner, account: PRIYA_ACCOUNT, actor, how: "profile" }),
    ).toThrow(/already linked to someone else/);
    expect(() =>
      linkTurnpanel(r.h.ctx, { personId: priya, account: SAM_ACCOUNT, actor, how: "profile" }),
    ).toThrow(/already have a TurnPanel account linked/);
  });

  it("unlinks, with an audit record, and frees the account for someone else", async () => {
    await r.connect(r.owner);
    const priya = await r.invite();
    expect(unlinkTurnpanel(r.h.ctx, { personId: r.owner, actor: { type: "person", id: r.owner } })).toBe(
      true,
    );
    expect(r.h.audit.actions()).toContain("turnpanel_account.unlinked");
    expect(unlinkTurnpanel(r.h.ctx, { personId: r.owner, actor: { type: "person", id: r.owner } })).toBe(
      false,
    );
    linkTurnpanel(r.h.ctx, {
      personId: priya,
      account: SAM_ACCOUNT,
      actor: { type: "person", id: priya },
      how: "profile",
    });
    expect(personLinkedTo(r.h.ctx, SAM_ACCOUNT.userId)).toBe(priya);
  });

  it("removes the link with the person", async () => {
    const priya = await r.invite();
    linkTurnpanel(r.h.ctx, {
      personId: priya,
      account: PRIYA_ACCOUNT,
      actor: { type: "person", id: priya },
      how: "profile",
    });
    removePerson(r.h.ctx, { by: r.h.asPerson(r.owner), personId: priya });
    expect(r.h.db.all("select 1 from identities where provider = 'turnpanel'")).toHaveLength(0);
  });
});

describe("finishing in the system browser (the desktop app)", () => {
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
  });

  const onThisComputer: ReqOptions = { base: LOCAL, remote: "127.0.0.1" };
  const handoffCookieOf = (res: Response) =>
    (res.headers.getSetCookie().find((c) => c.startsWith("tp_turnpanel_handoff=")) as string)
      .split(";")[0]
      ?.trim() as string;
  const start = async (query = "purpose=signin&next=/jobs", o: ReqOptions = {}) => {
    const res = await r.req(`/api/sign-in/turnpanel/start?${query}&handoff=1`, { ...onThisComputer, ...o });
    return { res, requestId: latestRequest() };
  };
  /** The system browser coming back: the same computer, but none of the app window's cookies. */
  const browserBack = (requestId: string, query = `request=${requestId}&code=${signInCode(requestId)}`) =>
    r.req(`/api/sign-in/turnpanel/callback?${query}`, onThisComputer);
  const claim = (cookie: string) => r.req("/api/sign-in/turnpanel/handoff", { ...onThisComputer, cookie });

  it("gives the app the address to open, then its window the session once the browser is back", async () => {
    const { res, requestId } = await start();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: `https://account.example.org/authorize?request=${requestId}` });
    expect((fake as FakeAddon).state.signInRequests[requestId]?.returnTo).toBe(
      `${LOCAL}/api/sign-in/turnpanel/callback`,
    );
    const cookie = handoffCookieOf(res);
    expect(await (await claim(cookie)).json()).toEqual({ state: "waiting" });

    const back = await browserBack(requestId);
    expect(back.status).toBe(200);
    expect(await back.text()).toContain("You can close this tab");
    // The browser gets no session: the app window does.
    expect(back.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);

    const done = await claim(cookie);
    expect(await done.json()).toEqual({ state: "done", next: "/jobs" });
    const session = done.headers.getSetCookie().find((c) => c.includes("session_token"));
    expect(session).toBeDefined();
    const who = await r.req("/api/whoami", { ...onThisComputer, cookie: Harness.cookieOf(done) });
    expect(await who.json()).toEqual({ personId: r.owner });
    // Claimed once.
    expect(await (await claim(cookie)).json()).toEqual({ state: "failed", code: "expired" });
  });

  it("only works on this computer's own server", async () => {
    expect((await start(undefined, { base: FRONT, remote: "192.168.1.9" })).res.status).toBe(400);
    expect(
      (await start(undefined, { base: "http://192.168.1.10:7337", remote: "127.0.0.1" })).res.status,
    ).toBe(400);
  });

  it("never hands the session to a window without the secret", async () => {
    const { res, requestId } = await start();
    await browserBack(requestId);
    const [name, value] = handoffCookieOf(res).split("=");
    const forged = `${name}=${(value as string).split(".")[0]}.not-the-secret`;
    expect(await (await claim(forged)).json()).toEqual({ state: "failed", code: "expired" });
  });

  it("tells the app why when the person cancelled or the account isn't linked", async () => {
    const cancelled = await start();
    expect(
      (await browserBack(cancelled.requestId, `request=${cancelled.requestId}&error=denied`)).status,
    ).toBe(400);
    expect(await (await claim(handoffCookieOf(cancelled.res))).json()).toEqual({
      state: "failed",
      code: "denied",
    });

    (fake as FakeAddon).state.signInUser = PRIYA_ACCOUNT;
    const stranger = await start();
    await browserBack(stranger.requestId);
    expect(await (await claim(handoffCookieOf(stranger.res))).json()).toEqual({
      state: "failed",
      code: "not_linked",
    });
    expect(r.h.audit.actions()).toContain("session.sign_in_failed");
  });

  it("links an account for the person signed in to the app window", async () => {
    const priya = await r.invite();
    const cookie = Harness.cookieOf(await r.h.signIn(PRIYA.email, PRIYA.password, { userAgent: UA }));
    (fake as FakeAddon).state.signInUser = PRIYA_ACCOUNT;
    const { res, requestId } = await start("purpose=link", { cookie });
    await browserBack(requestId);
    const done = await claim(joinCookies(cookie, handoffCookieOf(res)));
    expect(await done.json()).toEqual({ state: "done", next: `/people/${priya}` });
    expect(personLinkedTo(r.h.ctx, PRIYA_ACCOUNT.userId)).toBe(priya);
  });
});

describe("sign_in_methods", () => {
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
  });

  it("is reported by the methods route, with TurnPanel offered only when it is listed", async () => {
    const read = async () => (await (await r.req("/api/sign-in/methods")).json()) as Record<string, unknown>;
    expect(await read()).toMatchObject({
      methods: ["password", "code", "passkey", "turnpanel"],
      password: true,
      passkey: true,
      turnpanel: true,
    });
    r.config.values.signInMethods = ["turnpanel"];
    expect(await read()).toMatchObject({
      methods: ["turnpanel"],
      password: false,
      passkey: false,
      turnpanel: true,
    });
    r.config.values.signInMethods = ["password"];
    expect(await read()).toMatchObject({ methods: ["password"], password: true, turnpanel: false });
  });

  it("refuses signing in with TurnPanel when it isn't listed, but still lets people link their account", async () => {
    r.config.values.signInMethods = ["password", "passkey"];
    const res = await r.req("/api/sign-in/turnpanel/start?purpose=signin");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("forbidden");
    const cookie = await r.sessionCookie(SAM);
    expect((await r.req("/api/sign-in/turnpanel/start?purpose=link", { cookie })).status).toBe(302);
  });

  it("passes from=turnpanel on to TurnPanel's service and refuses any other from", async () => {
    const { res, requestId } = await begin(r, "purpose=signin&from=turnpanel");
    expect(res.status).toBe(302);
    expect((fake as FakeAddon).state.signInRequests[requestId]).toMatchObject({
      purpose: "signin",
      from: "turnpanel",
    });
    expect((await r.req("/api/sign-in/turnpanel/start?purpose=signin&from=elsewhere")).status).toBe(400);
    const plain = await begin(r, "purpose=signin");
    expect((fake as FakeAddon).state.signInRequests[plain.requestId]?.from).toBeUndefined();
  });
});

describe("accepting an invitation with TurnPanel", () => {
  const LEE = { userId: "tpu_lee_3", email: "lee@example.org", name: "Lee Park" };
  let token: string;
  beforeEach(async () => {
    r = await build();
    await r.connect(r.owner);
    token = createInvitation(r.h.ctx, { by: r.h.asPerson(r.owner), email: LEE.email, role: "member" }).token;
  });

  const accept = async (query = "") => {
    const started = await begin(r, `purpose=accept_invite&invite=${encodeURIComponent(token)}${query}`);
    expect(started.res.status).toBe(302);
    const back = await r.req(
      `/api/sign-in/turnpanel/callback?request=${started.requestId}&code=${signInCode(started.requestId)}`,
      { cookie: started.pending },
    );
    return { ...started, back };
  };
  const sessionOf = (res: Response) =>
    (res.headers.getSetCookie().find((c) => c.includes("session_token")) ?? "").split(";")[0] as string;

  it("lets someone invited sign in from Sign in with the invited email's account, without the link", async () => {
    (fake as FakeAddon).state.signInUser = LEE;
    const { pending, requestId } = await begin(r, "purpose=signin&next=/jobs");
    const back = await r.req(
      `/api/sign-in/turnpanel/callback?request=${requestId}&code=${signInCode(requestId)}`,
      { cookie: pending },
    );
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/jobs");
    const personId = personLinkedTo(r.h.ctx, LEE.userId) as string;
    expect(personId).toBeTruthy();
    expect(r.h.db.get("select role from people where user_id = ?", [personId])).toEqual({ role: "member" });
    expect(r.h.db.get("select accepted_at from invitations")).not.toEqual({ accepted_at: null });
    expect(await (await r.req("/api/whoami", { cookie: sessionOf(back) })).json()).toEqual({ personId });
  });

  it("does not accept an existing invitation through Personal sign-in", async () => {
    r.config.values.variant = "personal";
    (fake as FakeAddon).state.signInUser = LEE;
    const { pending, requestId } = await begin(r, "purpose=signin");
    const back = await r.req(
      `/api/sign-in/turnpanel/callback?request=${requestId}&code=${signInCode(requestId)}`,
      { cookie: pending },
    );
    expect(back.headers.get("location")).toContain("turnpanel_error=not_linked");
    expect(personLinkedTo(r.h.ctx, LEE.userId)).toBeUndefined();
    expect(r.h.db.get("select accepted_at from invitations")).toEqual({ accepted_at: null });
  });

  it("still refuses Sign in from an account whose email no invitation was sent to", async () => {
    (fake as FakeAddon).state.signInUser = { ...LEE, userId: "tpu_other", email: "someone@example.org" };
    const { pending, requestId } = await begin(r, "purpose=signin");
    const back = await r.req(
      `/api/sign-in/turnpanel/callback?request=${requestId}&code=${signInCode(requestId)}`,
      { cookie: pending },
    );
    expect(back.headers.get("location")).toBe("/sign-in?turnpanel_error=not_linked");
    expect(r.h.db.get("select accepted_at from invitations")).toEqual({ accepted_at: null });
  });

  it("doesn't use an expired invitation from Sign in", async () => {
    r.h.db.run("update invitations set expires_at = '2000-01-01T00:00:00.000Z'");
    (fake as FakeAddon).state.signInUser = LEE;
    const { pending, requestId } = await begin(r, "purpose=signin");
    const back = await r.req(
      `/api/sign-in/turnpanel/callback?request=${requestId}&code=${signInCode(requestId)}`,
      { cookie: pending },
    );
    expect(back.headers.get("location")).toBe("/sign-in?turnpanel_error=not_linked");
    expect(personLinkedTo(r.h.ctx, LEE.userId)).toBeUndefined();
  });

  it("makes the member linked to that account with no password, and signs them in", async () => {
    (fake as FakeAddon).state.signInUser = LEE;
    const { back, requestId } = await accept();
    expect((fake as FakeAddon).state.signInRequests[requestId]).toMatchObject({
      purpose: "accept_invite",
      loginHint: LEE.email,
    });
    expect(back.status).toBe(302);
    expect(back.headers.get("location")).toBe("/");
    const personId = personLinkedTo(r.h.ctx, LEE.userId) as string;
    expect(personId).toBeTruthy();
    expect(turnpanelLinkOf(r.h.ctx, personId)).toMatchObject({ linked: true, email: LEE.email });
    expect(
      r.h.db.get(`select email, name, "emailVerified" as v from "user" where id = ?`, [personId]),
    ).toEqual({
      email: LEE.email,
      name: LEE.name,
      v: 1,
    });
    expect(r.h.db.get("select role from people where user_id = ?", [personId])).toEqual({ role: "member" });
    // No password: nothing to sign in with but TurnPanel.
    expect(r.h.db.all(`select 1 from account where "userId" = ?`, [personId])).toEqual([]);
    expect(r.h.db.get("select accepted_at from invitations")).not.toEqual({ accepted_at: null });
    const me = await r.req("/api/whoami", { cookie: sessionOf(back) });
    expect(await me.json()).toEqual({ personId });
    expect(r.h.audit.actions()).toEqual(
      expect.arrayContaining(["turnpanel_account.linked", "person.joined", "session.sign_in"]),
    );
    // The link was used up.
    expect((await r.req(`/api/sign-in/turnpanel/start?purpose=accept_invite&invite=${token}`)).status).toBe(
      409,
    );
  });

  it("lands in the first invited space, and the preview names it, when the invitation adds spaces", async () => {
    r.h.db.run(
      "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_design', 'Design', 'regular', 'node_a', '2026-11-01')",
    );
    r.h.db.run("delete from invitations");
    token = createInvitation(r.h.ctx, {
      by: r.h.asPerson(r.owner),
      email: LEE.email,
      role: "member",
      spaces: [{ spaceId: "spc_design", role: "member" }],
    }).token;
    expect(previewInvitation(r.h.ctx, token).spaces).toEqual(["Design"]);
    (fake as FakeAddon).state.signInUser = LEE;
    const { back } = await accept();
    expect(back.headers.get("location")).toBe("/spaces/spc_design");
    const personId = personLinkedTo(r.h.ctx, LEE.userId) as string;
    expect(
      r.h.db.get("select role from space_members where space_id = 'spc_design' and user_id = ?", [personId]),
    ).toEqual({ role: "member" });
  });

  it("lands an invited person who came to Sign in in the invited space too", async () => {
    r.h.db.run(
      "insert into spaces (id, name, kind, home_node_id, created_at) values ('spc_design', 'Design', 'regular', 'node_a', '2026-11-01')",
    );
    r.h.db.run("delete from invitations");
    createInvitation(r.h.ctx, {
      by: r.h.asPerson(r.owner),
      email: LEE.email,
      role: "member",
      spaces: [{ spaceId: "spc_design", role: "viewer" }],
    });
    (fake as FakeAddon).state.signInUser = LEE;
    const { pending, requestId } = await begin(r, "purpose=signin");
    const back = await r.req(
      `/api/sign-in/turnpanel/callback?request=${requestId}&code=${signInCode(requestId)}`,
      { cookie: pending },
    );
    expect(back.headers.get("location")).toBe("/spaces/spc_design");
  });

  it("matches the email ignoring case and Unicode composition", async () => {
    token = createInvitation(r.h.ctx, {
      by: r.h.asPerson(r.owner),
      email: "ren\u00e9e@example.org",
      role: "member",
    }).token;
    // Decomposed: E then a combining acute accent, where the invitation has the single character é.
    (fake as FakeAddon).state.signInUser = { ...LEE, email: "RENE\u0301E@Example.org" };
    const { back } = await accept();
    expect(back.headers.get("location")).toBe("/");
    expect(personLinkedTo(r.h.ctx, LEE.userId)).toBeTruthy();
  });

  it("refuses an account with another email, back on the invitation page, and keeps the invitation", async () => {
    (fake as FakeAddon).state.signInUser = { ...LEE, email: "someone.else@example.org" };
    const { back } = await accept();
    expect(back.headers.get("location")).toBe(
      `/invite/${encodeURIComponent(token)}?turnpanel_error=email_mismatch`,
    );
    expect(back.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
    expect(personLinkedTo(r.h.ctx, LEE.userId)).toBeUndefined();
    expect(r.h.db.get("select accepted_at from invitations")).toEqual({ accepted_at: null });
    expect(
      r.h.db.get(`select 1 as x from "user" where email = ?`, ["someone.else@example.org"]),
    ).toBeUndefined();
    expect(r.h.audit.events.at(-1)).toMatchObject({
      action: "turnpanel_signin.refused",
      reason: "email_mismatch",
    });
    // Switch account asks TurnPanel's site which account to use.
    const again = await begin(r, `purpose=accept_invite&invite=${encodeURIComponent(token)}&switch=1`);
    expect((fake as FakeAddon).state.signInRequests[again.requestId]?.switchAccount).toBe(true);
  });

  it("refuses an account already linked to someone here", async () => {
    (fake as FakeAddon).state.signInUser = { ...SAM_ACCOUNT, email: LEE.email };
    const { back } = await accept();
    expect(back.headers.get("location")).toBe(
      `/invite/${encodeURIComponent(token)}?turnpanel_error=already_linked`,
    );
    expect(r.h.db.get("select accepted_at from invitations")).toEqual({ accepted_at: null });
  });

  it("refuses an invitation that can't be used, before going to TurnPanel", async () => {
    const res = await r.req("/api/sign-in/turnpanel/start?purpose=accept_invite&invite=not-a-token");
    expect(res.status).toBe(404);
    expect((await r.req("/api/sign-in/turnpanel/start?purpose=accept_invite")).status).toBe(400);
    expect(Object.keys((fake as FakeAddon).state.signInRequests)).toHaveLength(0);
  });

  it("is refused when TurnPanel isn't one of the organization's ways in", async () => {
    r.config.values.signInMethods = ["password"];
    expect(
      (await r.req(`/api/sign-in/turnpanel/start?purpose=accept_invite&invite=${encodeURIComponent(token)}`))
        .status,
    ).toBe(403);
  });
});
