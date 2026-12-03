import { isId } from "@turnpanel/api";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Harness, PRIYA, SAM } from "./harness.js";
import { consumeSetupLink, createOwner, createSetupLink, revokeSessions } from "./people.js";
import { hashSessionToken } from "./session-hash.js";

let h: Harness;
beforeEach(() => {
  h = new Harness();
});
afterEach(() => h.close());

describe("owner setup", () => {
  it("creates one owner and refuses a second", async () => {
    const { personId } = await createOwner(h.ctx, SAM);
    expect(h.db.get("select role, short_id from people where user_id = ?", [personId])).toMatchObject({
      role: "owner",
    });
    expect(h.db.get<{ short_id: string }>("select short_id from people")?.short_id ?? "").toMatch(
      /^[a-z2-7]{8}$/,
    );
    expect(h.db.get("select provider from identities where user_id = ?", [personId])).toEqual({
      provider: "local",
    });
    await expect(createOwner(h.ctx, PRIYA)).rejects.toMatchObject({ code: "conflict" });
    expect(h.db.all(`select 1 from "user"`)).toHaveLength(1);
  });

  it("gives people and keys prefixed ULID ids", async () => {
    const { personId } = await createOwner(h.ctx, SAM);
    expect(isId("person", personId)).toBe(true);
  });

  it("accepts a setup link once and refuses it when expired", async () => {
    const link = createSetupLink(h.ctx);
    expect(consumeSetupLink(h.ctx, link.token)).toBe(true);
    expect(consumeSetupLink(h.ctx, link.token)).toBe(false);
    const late = createSetupLink(h.ctx);
    h.now = new Date(h.now.getTime() + 25 * 3600 * 1000);
    await expect(createOwner(h.ctx, { ...SAM, setupToken: late.token })).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("links an owner made from the shell to their TurnPanel account, with no password", async () => {
    const { personId } = await createOwner(h.ctx, {
      name: "Robin Okafor",
      email: "robin@example.org",
      turnpanel: { userId: "tpu_robin_1" },
    });
    expect(
      h.db.all("select provider, subject from identities where user_id = ? order by provider", [personId]),
    ).toEqual([
      { provider: "local", subject: personId },
      { provider: "turnpanel", subject: "tpu_robin_1" },
    ]);
    expect(h.db.get(`select 1 as x from "account" where "userId" = ?`, [personId])).toBeUndefined();
    await expect(
      createOwner(h.ctx, { name: "Robin Okafor", email: "robin@example.org" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("refuses an owner with neither a password nor a TurnPanel account", async () => {
    await expect(
      createOwner(h.ctx, { name: "Robin Okafor", email: "robin@example.org" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("uses the setup link up when the owner is created with it", async () => {
    const link = createSetupLink(h.ctx);
    await createOwner(h.ctx, { ...SAM, setupToken: link.token });
    expect(consumeSetupLink(h.ctx, link.token)).toBe(false);
  });
});

describe("passwords", () => {
  it("refuses short and common passwords", async () => {
    await expect(createOwner(h.ctx, { ...SAM, password: "short1" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(createOwner(h.ctx, { ...SAM, password: "password123456" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(createOwner(h.ctx, { ...SAM, password: "Password1234!!" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    expect(h.db.all(`select 1 from "user"`)).toHaveLength(0);
  });

  it("refuses sign-up over HTTP and a short password at sign-in", async () => {
    const signUp = await h.post("/sign-up/email", { ...SAM });
    expect(signUp.status).toBeGreaterThanOrEqual(400);
    await createOwner(h.ctx, SAM);
    const short = await h.signIn(SAM.email, "short");
    expect(short.status).toBe(401);
  });

  it("refuses a common password when it is changed", async () => {
    await createOwner(h.ctx, SAM);
    const cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
    const res = await h.post(
      "/change-password",
      { currentPassword: SAM.password, newPassword: "qwertyuiop123" },
      { cookie },
    );
    expect(res.status).toBe(400);
  });

  it("does not phone home and keeps Better Auth telemetry off", async () => {
    expect(h.auth.options.telemetry?.enabled).toBe(false);
    const calls: unknown[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = ((...a: unknown[]) => {
      calls.push(a);
      return Promise.reject(new Error("no network in tests"));
    }) as typeof fetch;
    try {
      await createOwner(h.ctx, SAM);
      await h.signIn(SAM.email, SAM.password);
    } finally {
      globalThis.fetch = real;
    }
    expect(calls).toEqual([]);
  });
});

describe("session tokens", () => {
  it("stores only a hash, and the session still validates", async () => {
    await createOwner(h.ctx, SAM);
    const res = await h.signIn(SAM.email, SAM.password);
    expect(res.status).toBe(200);
    const cookie = Harness.cookieOf(res);
    const token = Harness.tokenOf(cookie);
    expect(token.length).toBeGreaterThan(10);
    const stored = h.db.all<{ token: string }>(`select token from "session"`);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.token).toBe(hashSessionToken(token));
    expect(stored[0]?.token).not.toBe(token);
    expect(JSON.stringify(h.db.all(`select * from "session"`))).not.toContain(token);

    const me = await h.get("/get-session", { cookie });
    expect(((await me.json()) as { user: { email: string } }).user.email).toBe(SAM.email);
    // Presenting the stored hash as a token must not work.
    const forged = `${cookie.split("=")[0]}=${encodeURIComponent(`${stored[0]?.token}.x`)}`;
    expect(await (await h.get("/get-session", { cookie: forged })).json()).toBeNull();
  });

  it("signs out by the real token and records it", async () => {
    await createOwner(h.ctx, SAM);
    const cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
    const [stored] = h.db.all<{ id: string; userId: string }>(`select id, "userId" from "session"`);
    expect((await h.post("/sign-out", {}, { cookie })).status).toBe(200);
    expect(h.db.all(`select 1 from "session"`)).toHaveLength(0);
    // The server hears of it, so the streams the session opened end too (ticket #213).
    expect(h.endedSessions).toEqual([{ id: stored?.id, userId: stored?.userId }]);
    // The cookie no longer signs anyone in.
    expect(await (await h.get("/get-session", { cookie })).json()).toBeNull();
    expect(h.audit.actions()).toContain("session.sign_out");
    expect(h.audit.actions()).toContain("session.sign_in");
  });
});

describe("revoking sessions (ticket #213)", () => {
  it("tells the server whose sessions ended, and only when some did", async () => {
    const { personId } = await createOwner(h.ctx, SAM);
    expect(revokeSessions(h.ctx, { personId })).toBe(0);
    expect(h.sessionsEndedFor).toEqual([]);
    const cookie = Harness.cookieOf(await h.signIn(SAM.email, SAM.password));
    expect(revokeSessions(h.ctx, { personId })).toBe(1);
    expect(h.sessionsEndedFor).toEqual([personId]);
    expect(await (await h.get("/get-session", { cookie })).json()).toBeNull();
  });
});

describe("sign-in strength by origin", () => {
  beforeEach(async () => {
    await createOwner(h.ctx, SAM);
  });

  it("allows a password alone on the local network", async () => {
    expect((await h.signIn(SAM.email, SAM.password, { origin: "lan" })).status).toBe(200);
  });

  it("allows a password alone from outside too (decided 2026-10-30), with no emailed code", async () => {
    const res = await h.signIn(SAM.email, SAM.password, { origin: "outside" });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(true);
    expect(h.mail).toHaveLength(0);
  });

  it("sets host-only __Host- cookies on HTTPS, so a sibling name on a shared domain can't set or shadow them", async () => {
    const res = await h.signIn(SAM.email, SAM.password, { origin: "outside" });
    const cookies = res.headers.getSetCookie().filter((c) => c.includes("better-auth"));
    expect(cookies.length).toBeGreaterThan(0);
    for (const c of cookies) {
      expect(c.startsWith("__Host-better-auth.")).toBe(true);
      expect(c).toMatch(/; Secure/i);
      expect(c).toMatch(/; Path=\//i);
      expect(c).not.toMatch(/; Domain=/i);
    }
  });

  it("still signs in with an emailed code, from outside as from anywhere", async () => {
    await h.post(
      "/email-otp/send-verification-otp",
      { email: SAM.email, type: "sign-in" },
      { origin: "outside" },
    );
    const code = /^(\d{6})$/m.exec(h.mail[0]?.text ?? "")?.[1];
    expect(code).toBeDefined();
    const res = await h.post("/sign-in/email-otp", { email: SAM.email, otp: code }, { origin: "outside" });
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(true);
    // Single use.
    const again = await h.post("/sign-in/email-otp", { email: SAM.email, otp: code }, { origin: "outside" });
    expect(again.status).toBeGreaterThanOrEqual(400);
    // The code is stored hashed.
    expect(JSON.stringify(h.db.all(`select value from verification`))).not.toContain(code as string);
  });

  it("refuses a wrong password from outside without sending a code", async () => {
    const res = await h.signIn(SAM.email, "not the right one 99", { origin: "outside" });
    expect(res.status).toBe(401);
    expect(h.mail).toHaveLength(0);
    expect(h.audit.actions()).toContain("session.sign_in_failed");
  });

  it("answers the same whether or not the email has an account", async () => {
    const known = await h.post("/email-otp/send-verification-otp", { email: SAM.email, type: "sign-in" });
    const unknown = await h.post("/email-otp/send-verification-otp", {
      email: "nobody@example.org",
      type: "sign-in",
    });
    expect(known.status).toBe(unknown.status);
    expect(await known.json()).toEqual(await unknown.json());
    expect(h.mail.map((m) => m.to)).toEqual([SAM.email]);
  });

  it("locks out an email for longer after each failure", async () => {
    for (let i = 0; i < 6; i++) await h.signIn(SAM.email, "wrong wrong wrong 1", { origin: "lan" });
    const locked = await h.signIn(SAM.email, SAM.password, { origin: "lan" });
    expect(locked.status).toBe(429);
  });

  it("sends no code when SMTP isn't set up", async () => {
    const bare = new Harness({ smtp: false });
    try {
      await createOwner(bare.ctx, SAM);
      const res = await bare.post("/email-otp/send-verification-otp", { email: SAM.email, type: "sign-in" });
      expect(res.status).toBe(404);
      // And a password from outside still signs in, with no code to send (decided 2026-10-30).
      const outside = await bare.signIn(SAM.email, SAM.password, { origin: "outside" });
      expect(outside.status).toBe(200);
    } finally {
      bare.close();
    }
  });
});
