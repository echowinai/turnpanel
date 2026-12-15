import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../http/app.js";
import { CredentialResolver, TokenIssuer } from "./credentials.js";
import { DirectoryFacts } from "./directory-facts.js";
import { Harness, PRIYA, SAM } from "./harness.js";
import { createKey, revokeKey } from "./keys.js";
import { acceptInvitation, createInvitation, createOwner, removePerson } from "./people.js";
import { mountAuth } from "./routes.js";

let h: Harness;
let owner: string;
let issuer: TokenIssuer;
let live: Set<string>;
let resolver: CredentialResolver;
const lan = { origin: "lan", ip: "192.168.1.9", userAgent: "test-agent" } as const;
const internal = { origin: "internal", ip: "10.0.0.2" } as const;

beforeEach(async () => {
  h = new Harness();
  owner = (await createOwner(h.ctx, SAM)).personId;
  issuer = new TokenIssuer(new Uint8Array(32).fill(7), () => h.now.getTime());
  live = new Set(["job_a"]);
  resolver = new CredentialResolver({
    auth: h.auth,
    db: h.db,
    tokens: issuer,
    isLive: (id) => live.has(id),
    now: () => h.now,
  });
});
afterEach(() => h.close());

const bearer = (t: string, extra: Record<string, string> = {}) =>
  new Headers({ authorization: `Bearer ${t}`, ...extra });

describe("sessions", () => {
  it("resolves a session cookie to a person with every space", async () => {
    const cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
    const p = await resolver.authenticate(new Headers({ cookie, "x-turnpanel-client": "cli" }), lan);
    expect(p).toMatchObject({
      caller: "session",
      personId: owner,
      workspaceRole: "owner",
      spaces: "all",
      origin: "lan",
      via: "cli",
      ip: "192.168.1.9",
    });
    const [stored] = h.db.all<{ id: string }>(`select id from "session"`);
    expect(p?.sessionId).toBe(stored?.id);
  });

  it("refuses a session used with another User-Agent, a missing cookie, and any cookie on the internal listener", async () => {
    const cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
    expect(
      await resolver.authenticate(new Headers({ cookie }), { ...lan, userAgent: "other-agent/1.0" }),
    ).toBeNull();
    expect(await resolver.authenticate(new Headers(), lan)).toBeNull();
    expect(await resolver.authenticate(new Headers({ cookie }), internal)).toBeNull();
  });

  it("uses a session only from a page on this server or one of the organization's own origins", async () => {
    const own = new CredentialResolver({
      auth: h.auth,
      db: h.db,
      tokens: issuer,
      ownOrigins: () => ["https://studio.example.com"],
      now: () => h.now,
    });
    const cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
    const from = (origin: string, host = "192.168.1.10:7337") => new Headers({ cookie, origin, host });
    expect(await own.authenticate(from("http://192.168.1.10:7337"), lan)).toMatchObject({ personId: owner });
    expect(await own.authenticate(from("https://studio.example.com"), lan)).toMatchObject({
      personId: owner,
    });
    // A space's server on another port of this machine, a sibling name on a shared domain, an opaque page.
    expect(await own.authenticate(from("http://192.168.1.10:3000"), lan)).toBeNull();
    expect(await own.authenticate(from("https://other.example.com", "studio.example.com"), lan)).toBeNull();
    expect(await own.authenticate(from("null"), lan)).toBeNull();
    // An API key isn't sent by a browser on its own, so a page's Origin doesn't change it.
    const key = await createKey(h.ctx, {
      by: h.asPerson(owner),
      personId: owner,
      name: "script",
      scope: "read",
      spaces: "all",
    });
    expect(
      await own.authenticate(bearer(key.key, { origin: "http://192.168.1.10:3000" }), lan),
    ).toMatchObject({
      caller: "key",
    });
  });
});

describe("api keys", () => {
  it("resolves a key with its scope and spaces, and not on the internal listener", async () => {
    const key = await createKey(h.ctx, {
      by: h.asPerson(owner),
      personId: owner,
      name: "cli",
      scope: "act",
      spaces: ["spc_one"],
    });
    expect(key.key.startsWith("tp_key_")).toBe(true);
    expect(isId(key.id)).toBe(true);
    const days = (new Date(key.expiresAt as string).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(89);
    expect(days).toBeLessThan(91);
    expect(JSON.stringify(h.db.all("select key from apikey"))).not.toContain(key.key);

    const p = await resolver.authenticate(bearer(key.key), { origin: "outside", ip: "203.0.113.5" });
    expect(p).toMatchObject({
      caller: "key",
      personId: owner,
      scope: "act",
      spaces: ["spc_one"],
      keyId: key.id,
    });
    expect(await resolver.authenticate(bearer(key.key), internal)).toBeNull();
    expect(await resolver.authenticate(bearer(`${key.key}x`), lan)).toBeNull();
    expect(h.audit.actions()).toContain("key.created");
  });

  it("refuses revoked, expired and removed-person keys", async () => {
    const a = await createKey(h.ctx, {
      by: h.asPerson(owner),
      personId: owner,
      name: "a",
      scope: "read",
      spaces: "all",
    });
    revokeKey(h.ctx, { by: h.asPerson(owner), keyId: a.id });
    expect(await resolver.authenticate(bearer(a.key), lan)).toBeNull();
    expect(h.audit.actions()).toContain("key.revoked");

    const b = await createKey(h.ctx, {
      by: h.asPerson(owner),
      personId: owner,
      name: "b",
      scope: "read",
      spaces: "all",
      expiresInSeconds: 86_400,
    });
    expect(await resolver.authenticate(bearer(b.key), lan)).toMatchObject({ spaces: "all" });
    h.db.run(`update apikey set "expiresAt" = ? where id = ?`, [
      new Date(Date.now() - 1000).toISOString(),
      b.id,
    ]);
    expect(await resolver.authenticate(bearer(b.key), lan)).toBeNull();

    const inv = createInvitation(h.ctx, { by: h.asPerson(owner), email: PRIYA.email, role: "member" });
    const priya = (
      await acceptInvitation(h.ctx, { token: inv.token, name: PRIYA.name, password: PRIYA.password })
    ).personId;
    const c = await createKey(h.ctx, {
      by: h.asPerson(owner),
      personId: priya,
      name: "c",
      scope: "manage",
      spaces: [],
    });
    expect(await resolver.authenticate(bearer(c.key), lan)).toMatchObject({ scope: "manage" });
    removePerson(h.ctx, { by: h.asPerson(owner), personId: priya });
    expect(await resolver.authenticate(bearer(c.key), lan)).toBeNull();
  });
});

describe("job and run tokens", () => {
  const claims = { spaceId: "spc_one", personId: undefined as string | undefined, ttlMs: 60_000 };

  it("is refused on the direct listener and accepted on the internal one", async () => {
    const job = issuer.issueJobToken("job_a", { ...claims, personId: owner });
    expect(await resolver.authenticate(bearer(job), lan)).toBeNull();
    expect(await resolver.authenticate(bearer(job), { origin: "outside" })).toBeNull();
    expect(await resolver.authenticate(bearer(job), internal)).toMatchObject({
      caller: "job",
      jobId: "job_a",
      personId: owner,
      spaces: ["spc_one"],
      origin: "internal",
    });
    const run = issuer.issueRunToken("run_a", claims);
    expect(await resolver.authenticate(bearer(run), internal)).toMatchObject({
      caller: "run",
      runId: "run_a",
      spaces: ["spc_one"],
    });
  });

  it("turns a run token that names an app into an app caller", async () => {
    const token = issuer.issueRunToken("run_tool", { ...claims, personId: owner, appId: "app_x" });
    expect(await resolver.authenticate(bearer(token), internal)).toMatchObject({
      caller: "app",
      appId: "app_x",
      runId: "run_tool",
      personId: owner,
      spaces: ["spc_one"],
    });
  });

  it("refuses tampered, expired, re-labelled, wrongly keyed and deleted-job tokens", async () => {
    const job = issuer.issueJobToken("job_a", claims);
    const [payload, mac] = job.slice("tp_job_".length).split(".") as [string, string];
    const forgedPayload = Buffer.from(
      JSON.stringify({ jobId: "job_a", spaceId: "spc_other", exp: h.now.getTime() + 1e9 }),
    ).toString("base64url");
    expect(await resolver.authenticate(bearer(`tp_job_${forgedPayload}.${mac}`), internal)).toBeNull();
    expect(await resolver.authenticate(bearer(`tp_run_${payload}.${mac}`), internal)).toBeNull();
    expect(await resolver.authenticate(bearer(`${job}A`), internal)).toBeNull();
    const other = new TokenIssuer(new Uint8Array(32).fill(9), () => h.now.getTime());
    expect(await resolver.authenticate(bearer(other.issueJobToken("job_a", claims)), internal)).toBeNull();

    live.delete("job_a");
    expect(await resolver.authenticate(bearer(job), internal)).toBeNull();
    live.add("job_a");
    expect(await resolver.authenticate(bearer(job), internal)).not.toBeNull();
    h.now = new Date(h.now.getTime() + 61_000);
    expect(await resolver.authenticate(bearer(job), internal)).toBeNull();
  });

  it("refuses a job token made for whoever owned the job before a takeover", async () => {
    const owners = new Map([["job_a", owner]]);
    const strict = new CredentialResolver({
      auth: h.auth,
      db: h.db,
      tokens: issuer,
      isLive: (id, personId) => owners.has(id) && (personId === undefined || owners.get(id) === personId),
      now: () => h.now,
    });
    const token = issuer.issueJobToken("job_a", { ...claims, personId: owner });
    expect(await strict.authenticate(bearer(token), internal)).toMatchObject({ jobId: "job_a" });
    owners.set("job_a", "usr_someone_else");
    expect(await strict.authenticate(bearer(token), internal)).toBeNull();
  });

  it("needs a 32-byte key", () => {
    expect(() => new TokenIssuer(new Uint8Array(16))).toThrow(/32 bytes/);
  });
});

describe("mountAuth", () => {
  it("overwrites an origin header the client sent", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("origin", { origin: "outside", ip: "203.0.113.5" });
      await next();
    });
    let seen: Headers | undefined;
    const spy = {
      ...h.auth,
      handler: async (req: Request) => {
        seen = req.headers;
        return Response.json({});
      },
    } as typeof h.auth;
    mountAuth(app, spy);
    await app.request("https://panel.example.org/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-turnpanel-origin": "local",
        "x-turnpanel-ip": "127.0.0.1",
      },
      body: JSON.stringify({ email: SAM.email, password: SAM.password }),
    });
    expect(seen?.get("x-turnpanel-origin")).toBe("outside");
    expect(seen?.get("x-turnpanel-ip")).toBe("203.0.113.5");
  });

  it("is not reachable from the internal listener", async () => {
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("origin", { origin: "internal", ip: "10.0.0.2" });
      await next();
    });
    mountAuth(app, h.auth);
    expect((await app.request("https://panel.example.org/api/auth/get-session")).status).toBe(404);
  });
});

describe("DirectoryFacts", () => {
  it("answers from the directory", async () => {
    let air = false;
    const facts = new DirectoryFacts(h.db, () => air);
    expect(facts.workspaceRole(owner)).toBe("owner");
    expect(facts.workspaceRole("usr_nobody")).toBeUndefined();
    expect(facts.membershipRole(owner, "spc_one")).toBeUndefined();
    h.db.run(
      "insert into space_members (space_id, user_id, role, added_at) values ('spc_one', ?, 'admin', 'x')",
      [owner],
    );
    expect(facts.membershipRole(owner, "spc_one")).toBe("admin");
    expect(facts.spaceKind("spc_one")).toBe("regular");
    // Archived spaces are still answered so admins can restore them.
    expect(facts.spaceKind("spc_old")).toBe("regular");
    expect(facts.spaceKind("spc_missing")).toBeUndefined();
    air = true;
    expect(facts.airGapped()).toBe(true);
    const inv = createInvitation(h.ctx, { by: h.asPerson(owner), email: PRIYA.email, role: "member" });
    const priya = (
      await acceptInvitation(h.ctx, { token: inv.token, name: PRIYA.name, password: PRIYA.password })
    ).personId;
    removePerson(h.ctx, { by: h.asPerson(owner), personId: priya });
    expect(facts.workspaceRole(priya)).toBeUndefined();
  });
});

function isId(id: string): boolean {
  return /^key_[0-9a-hjkmnp-tv-z]{26}$/.test(id);
}

describe("Director tokens", () => {
  const directorResolver = (current: { personId: string; jobId: string; spaceId: string } | null) =>
    new CredentialResolver({
      auth: h.auth,
      db: h.db,
      tokens: issuer,
      isLive: () => true,
      director: {
        current: (personId, jobId) =>
          current && current.personId === personId && current.jobId === jobId
            ? { spaceId: current.spaceId }
            : null,
      },
      now: () => h.now,
    });

  it("resolve to the person as a Director in every space while it is their current one", async () => {
    const token = issuer.issueJobToken("job_director", {
      spaceId: "spc_director",
      personId: owner,
      ttlMs: 60_000,
      director: true,
    });
    const r = directorResolver({ personId: owner, jobId: "job_director", spaceId: "spc_director" });
    expect(await r.authenticate(bearer(token), internal)).toMatchObject({
      caller: "director",
      personId: owner,
      workspaceRole: "owner",
      spaces: "all",
      jobId: "job_director",
      directorSpaceId: "spc_director",
    });
    // No longer the current Director job, or no Director module at all: refused, never a plain job token.
    expect(await directorResolver(null).authenticate(bearer(token), internal)).toBeNull();
    expect(await resolver.authenticate(bearer(token), internal)).toBeNull();
  });

  it("are refused for someone who isn't an organization admin", async () => {
    const inv = createInvitation(h.ctx, { by: h.asPerson(owner), email: PRIYA.email, role: "member" });
    const priya = (
      await acceptInvitation(h.ctx, { token: inv.token, name: PRIYA.name, password: PRIYA.password })
    ).personId;
    const token = issuer.issueJobToken("job_director", {
      spaceId: "spc_director",
      personId: priya,
      ttlMs: 60_000,
      director: true,
    });
    const r = directorResolver({ personId: priya, jobId: "job_director", spaceId: "spc_director" });
    expect(await r.authenticate(bearer(token), internal)).toBeNull();
  });
});
