import { randomBytes } from "node:crypto";
import type { Settings } from "@turnpanel/config";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../http/app.js";
import { requestOrigin } from "../http/origin.js";
import type { SmtpMessage } from "../notifications/smtp.js";
import { Harness, PRIYA, SAM } from "./harness.js";
import { createPasswordLink } from "./password-link.js";
import { mountPasswordReset, RESET_LINK_MINUTES, RESET_REQUESTED } from "./password-reset.js";
import { acceptInvitation, createInvitation, createOwner, removePerson } from "./people.js";

/**
 * Forgot password (identity.md section 6): an emailed link, offered only where mail can go out, that works once and
 * for a short time, and a request that answers the same whether or not the email has an account.
 */

type Config = Pick<Settings, "signInMethods" | "variant">;
let h: Harness | undefined;
afterEach(() => h?.close());

const NEW_PASSWORD = "quiet meadow lantern 93";

function rig(o: { mail?: boolean; config?: Config; failSend?: boolean } = {}) {
  h = new Harness();
  const harness = h;
  const sent: SmtpMessage[] = [];
  const config: Config = o.config ?? { signInMethods: undefined, variant: "server" };
  let now = new Date();
  const mail = {
    send: async (m: SmtpMessage) => {
      if (o.failSend) throw new Error("connection refused");
      sent.push(m);
    },
  };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const r = requestOrigin(c.env.listener, c.env.remoteAddress, c.req.raw.headers, []);
    c.set("origin", { origin: r.origin, ip: r.ip, userAgent: c.req.header("user-agent") });
    await next();
  });
  const key = randomBytes(32);
  const logged: string[] = [];
  mountPasswordReset(app, harness.ctx, key, {
    mail: () => (o.mail === false ? undefined : mail),
    config: () => config,
    linkBase: () => "https://panel.example.org",
    organization: () => "Acme Studio",
    log: (line) => logged.push(line),
    now: () => now,
  });
  app.onError((err) => {
    const e = err as { status?: number; code?: string; message: string; details?: unknown };
    return Response.json(
      { code: e.code, message: e.message, details: e.details },
      { status: e.status ?? 500 },
    );
  });
  const call = async (path: string, body: unknown, ip = "203.0.113.9") => {
    const res = await app.request(
      `https://panel.example.org${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "test-agent" },
        body: JSON.stringify(body),
      },
      { listener: "direct", remoteAddress: ip },
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, res };
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const tokenIn = (m: SmtpMessage | undefined): string => {
    const match = m?.text.match(/reset-password\?token=([^\s]+)/);
    if (!match?.[1]) throw new Error("No reset link in the email.");
    return decodeURIComponent(match[1]);
  };
  return {
    h: harness,
    sent,
    call,
    settle,
    tokenIn,
    key,
    logged,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
  };
}

describe("password reset by email", () => {
  it("resets a password from start to finish and signs the person in", async () => {
    const r = rig();
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const old = Harness.cookieOf(await r.h.signIn(SAM.email, SAM.password));

    const asked = await r.call("/api/v1/password-reset/request", { email: " Sam@Example.org " });
    expect(asked.status).toBe(200);
    expect(asked.body).toEqual({ ok: true, message: RESET_REQUESTED });
    await r.settle();
    expect(r.sent).toHaveLength(1);
    const email = r.sent[0] as SmtpMessage;
    expect(email).toMatchObject({
      to: SAM.email,
      kind: "password_reset",
      subject: "Reset your TurnPanel password",
    });
    expect(email.text).toContain(`expires in ${RESET_LINK_MINUTES} minutes`);
    expect(email.html).toContain("Choose a new password");
    expect(email.html).toContain("Acme Studio");
    const token = r.tokenIn(email);
    expect(email.text).toContain("https://panel.example.org/reset-password?token=");

    expect((await r.call("/api/v1/password-reset/check", { token })).status).toBe(200);
    const done = await r.call("/api/v1/password-reset", { token, password: NEW_PASSWORD });
    expect(done.status).toBe(200);
    expect(done.res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(true);

    expect((await r.h.signIn(SAM.email, SAM.password)).status).toBe(401);
    expect((await r.h.signIn(SAM.email, NEW_PASSWORD)).status).toBe(200);
    // Whoever had the old password is signed out.
    const session = await r.h.auth.api.getSession({ headers: new Headers({ cookie: old }) });
    expect(session).toBeNull();
    expect(r.h.audit.events.some((a) => a.action === "password.changed" && a.target?.id === owner)).toBe(
      true,
    );
  });

  it("answers an unknown, a removed or a password-less email exactly as a known one, and sends nothing", async () => {
    const r = rig();
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    createInvitation(r.h.ctx, { by: r.h.asPerson(owner), email: PRIYA.email, role: "member" });
    const known = await r.call("/api/v1/password-reset/request", { email: SAM.email });
    const unknown = await r.call("/api/v1/password-reset/request", { email: "nobody@example.org" });
    const invited = await r.call("/api/v1/password-reset/request", { email: PRIYA.email });
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(invited.body).toEqual(known.body);
    await r.settle();
    expect(r.sent.map((m) => m.to)).toEqual([SAM.email]);
  });

  it("sends nothing to a removed person", async () => {
    const r = rig();
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const inv = createInvitation(r.h.ctx, { by: r.h.asPerson(owner), email: PRIYA.email, role: "member" });
    const priya = (
      await acceptInvitation(r.h.ctx, { token: inv.token, name: PRIYA.name, password: PRIYA.password })
    ).personId;
    removePerson(r.h.ctx, { by: r.h.asPerson(owner), personId: priya });
    const res = await r.call("/api/v1/password-reset/request", { email: PRIYA.email });
    expect(res.body).toEqual({ ok: true, message: RESET_REQUESTED });
    await r.settle();
    expect(r.sent).toEqual([]);
  });

  it("refuses a link once it has been used, and every older link with it", async () => {
    const r = rig();
    await createOwner(r.h.ctx, SAM);
    await r.call("/api/v1/password-reset/request", { email: SAM.email });
    await r.call("/api/v1/password-reset/request", { email: SAM.email });
    await r.settle();
    const [first, second] = r.sent.map((m) => r.tokenIn(m));
    expect((await r.call("/api/v1/password-reset", { token: second, password: NEW_PASSWORD })).status).toBe(
      200,
    );
    for (const token of [second, first]) {
      const again = await r.call("/api/v1/password-reset", { token, password: "another fine password 8" });
      expect(again.status).toBe(403);
      expect(again.body.message).toMatch(/expired or has already been used/);
      expect(again.body.details).toEqual({ reason: "link_unusable" });
      expect((await r.call("/api/v1/password-reset/check", { token })).status).toBe(403);
    }
  });

  it("refuses a link after it expires", async () => {
    const r = rig();
    await createOwner(r.h.ctx, SAM);
    await r.call("/api/v1/password-reset/request", { email: SAM.email });
    await r.settle();
    const token = r.tokenIn(r.sent[0]);
    r.advance(RESET_LINK_MINUTES * 60 * 1000 + 1000);
    const res = await r.call("/api/v1/password-reset/check", { token });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/expired/);
  });

  it("never takes an admin's set-password link, nor a forged one", async () => {
    const r = rig();
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const { token } = await createPasswordLink(r.h.ctx, r.key, owner);
    expect((await r.call("/api/v1/password-reset", { token, password: NEW_PASSWORD })).status).toBe(403);
    const forged = await createPasswordLink(r.h.ctx, randomBytes(32), owner, new Date(), {
      purpose: "reset",
    });
    expect((await r.call("/api/v1/password-reset/check", { token: forged.token })).status).toBe(403);
    expect((await r.call("/api/v1/password-reset/check", { token: "not.a-token" })).status).toBe(403);
  });

  it("holds the new password to the sign-up rules", async () => {
    const r = rig();
    await createOwner(r.h.ctx, SAM);
    await r.call("/api/v1/password-reset/request", { email: SAM.email });
    await r.settle();
    const token = r.tokenIn(r.sent[0]);
    const short = await r.call("/api/v1/password-reset", { token, password: "short" });
    expect(short.status).toBe(400);
    // A refused password doesn't use the link up.
    expect((await r.call("/api/v1/password-reset/check", { token })).status).toBe(200);
  });

  it("limits requests per client, and quietly stops sending to one address", async () => {
    const r = rig();
    await createOwner(r.h.ctx, SAM);
    for (let i = 0; i < 5; i++) {
      const res = await r.call("/api/v1/password-reset/request", { email: SAM.email }, "203.0.113.20");
      expect(res.body).toEqual({ ok: true, message: RESET_REQUESTED });
    }
    await r.settle();
    expect(r.sent).toHaveLength(3);
    for (let i = 0; i < 5; i++)
      await r.call("/api/v1/password-reset/request", { email: `n${i}@example.org` }, "203.0.113.20");
    const limited = await r.call("/api/v1/password-reset/request", { email: SAM.email }, "203.0.113.20");
    expect(limited.status).toBe(429);
    // Another client is unaffected.
    expect(
      (await r.call("/api/v1/password-reset/request", { email: "n9@example.org" }, "203.0.113.21")).status,
    ).toBe(200);
  });

  it("answers the same when sending fails, and logs why", async () => {
    const r = rig({ failSend: true });
    await createOwner(r.h.ctx, SAM);
    const res = await r.call("/api/v1/password-reset/request", { email: SAM.email });
    expect(res.body).toEqual({ ok: true, message: RESET_REQUESTED });
    await r.settle();
    expect(r.logged.join("\n")).toMatch(/couldn't be sent: connection refused/);
  });

  it.each([
    ["no mail sender", { mail: false }],
    ["passwords not used", { config: { signInMethods: ["passkey", "turnpanel"], variant: "server" } }],
    ["Personal", { config: { signInMethods: undefined, variant: "personal" } }],
  ] as const)("is switched off with %s", async (_name, o) => {
    const r = rig(o as Parameters<typeof rig>[0]);
    await createOwner(r.h.ctx, SAM);
    for (const [path, body] of [
      ["/api/v1/password-reset/request", { email: SAM.email }],
      ["/api/v1/password-reset/check", { token: "x.y" }],
      ["/api/v1/password-reset", { token: "x.y", password: NEW_PASSWORD }],
    ] as const) {
      expect((await r.call(path, body)).status, path).toBe(404);
    }
    await r.settle();
    expect(r.sent).toEqual([]);
  });

  it("leaves Better Auth's own reset routes and reset codes off", async () => {
    const r = rig();
    await createOwner(r.h.ctx, SAM);
    for (const [path, body] of [
      ["/request-password-reset", { email: SAM.email }],
      ["/reset-password", { token: "x", newPassword: NEW_PASSWORD }],
      ["/email-otp/request-password-reset", { email: SAM.email }],
      ["/email-otp/reset-password", { email: SAM.email, otp: "123456", password: NEW_PASSWORD }],
      ["/email-otp/send-verification-otp", { email: SAM.email, type: "forget-password" }],
    ] as const) {
      expect((await r.h.post(path, body)).status, path).toBe(404);
    }
    expect(r.h.mail).toEqual([]);
  });
});
