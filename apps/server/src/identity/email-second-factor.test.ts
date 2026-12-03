import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../http/app.js";
import { CODE_ATTEMPTS, RESEND_SECONDS } from "./email-second-factor.js";
import { Harness, PRIYA, SAM } from "./harness.js";
import { createInvitation, createOwner } from "./people.js";
import { mountSecondFactor } from "./second-factor-routes.js";
import { mountSetup } from "./setup-route.js";

/**
 * The emailed code after a correct password (identity.md section 3.2): on by default while the organization can send
 * email, off with the setting or without email, single use, short-lived and limited.
 */

const UA = "Mozilla/5.0 (Macintosh) Firefox/140.0";

type Challenge = { challenge: string; email: string; purpose: string; attemptsLeft: number };
type Answer = { status: number; body: Record<string, unknown>; cookies: string[] };

let h: Harness | undefined;
afterEach(() => h?.close());

async function rig(o: { enabled?: boolean; smtp?: boolean } = {}) {
  let enabled = o.enabled ?? true;
  h = new Harness({ secondFactor: () => enabled, ...(o.smtp === false ? { smtp: false } : {}) });
  const harness = h;
  const owner = (await createOwner(harness.ctx, SAM)).personId;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("origin", { origin: "lan", ip: "192.168.7.20", userAgent: UA });
    await next();
  });
  mountSecondFactor(app, {
    ...harness.ctx,
    secondFactor: harness.secondFactor as NonNullable<Harness["secondFactor"]>,
  });
  mountSetup(app, harness.ctx);
  app.onError((err) => {
    const e = err as { status?: number; code?: string; message: string; details?: unknown };
    return Response.json(
      { code: e.code, message: e.message, details: e.details },
      { status: e.status ?? 500 },
    );
  });
  const post = async (path: string, body: unknown): Promise<Answer> => {
    const res = await app.request(`https://panel.example.org${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as Record<string, unknown>,
      cookies: res.headers.getSetCookie(),
    };
  };
  const signIn = async (password = SAM.password) => {
    const res = await harness.signIn(SAM.email, password, { userAgent: UA });
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, res };
  };
  const lastCode = () => /\b(\d{6})\b/.exec(harness.mail.at(-1)?.text ?? "")?.[1] ?? "";
  const verify = (challenge: string, code: string) => post("/api/sign-in/code", { challenge, code });
  const setEnabled = (v: boolean) => {
    enabled = v;
  };
  return { h: harness, owner, post, signIn, lastCode, verify, setEnabled };
}

const sessionSet = (cookies: string[]) =>
  cookies.some((c) => c.includes("session_token=") && !c.includes("Max-Age=0"));

describe("the emailed code after a password", () => {
  it("answers a correct password with a code step instead of a session, and the code signs in once", async () => {
    const r = await rig();
    const first = await r.signIn();
    expect(first.status).toBe(200);
    expect(first.res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
    const step = first.body.secondFactor as Challenge;
    expect(step).toMatchObject({ email: SAM.email, purpose: "sign_in", attemptsLeft: CODE_ATTEMPTS });
    expect(r.h.mail.at(-1)).toMatchObject({ to: SAM.email, subject: "Your TurnPanel sign-in code" });
    expect(r.h.audit.events.some((a) => a.action === "session.sign_in")).toBe(false);

    const ok = await r.verify(step.challenge, r.lastCode());
    expect(ok.status).toBe(200);
    expect(sessionSet(ok.cookies)).toBe(true);
    expect(r.h.audit.events.some((a) => a.action === "session.sign_in")).toBe(true);
    // The code reached the mailbox, so the email counts as verified now.
    expect(
      r.h.db.get<{ v: number }>(`select "emailVerified" as v from "user" where id = ?`, [r.owner])?.v,
    ).toBe(1);

    const again = await r.verify(step.challenge, r.lastCode());
    expect(again.status).toBe(400);
    expect(again.body).toMatchObject({ details: { reason: "used" } });
    expect(again.body.message).toMatch(/already been used/);
  });

  it("still refuses a wrong password, without sending anything", async () => {
    const r = await rig();
    const wrong = await r.signIn("not the password at all");
    expect(wrong.status).toBe(401);
    expect(r.h.mail).toHaveLength(0);
    expect(r.h.audit.events.at(-1)).toMatchObject({
      action: "session.sign_in_failed",
      reason: "wrong_password",
    });
  });

  it("says how many tries are left for a wrong code, and voids the challenge after too many", async () => {
    const r = await rig();
    const step = (await r.signIn()).body.secondFactor as Challenge;
    const good = r.lastCode();
    const bad = good === "000000" ? "111111" : "000000";
    const first = await r.verify(step.challenge, bad);
    expect(first.status).toBe(400);
    expect(first.body).toMatchObject({ details: { reason: "wrong", attemptsLeft: CODE_ATTEMPTS - 1 } });
    expect(first.body.message).toMatch(/isn't right.*4 tries left/);
    for (let i = 2; i < CODE_ATTEMPTS; i++) await r.verify(step.challenge, bad);
    const last = await r.verify(step.challenge, bad);
    expect(last.status).toBe(429);
    expect(last.body).toMatchObject({ details: { reason: "attempts" } });
    // Even the right code is no use on a void challenge.
    const late = await r.verify(step.challenge, good);
    expect(late.body).toMatchObject({ details: { reason: "gone" } });
    expect(r.h.audit.events.filter((a) => a.action === "sign_in_code.refused").length).toBeGreaterThanOrEqual(
      CODE_ATTEMPTS,
    );
  });

  it("locks the email out after repeated failures across sign-ins, like the password lockout", async () => {
    const r = await rig();
    let locked: Answer | undefined;
    for (let round = 0; round < 3 && !locked; round++) {
      const step = (await r.signIn()).body.secondFactor as Challenge;
      const bad = r.lastCode() === "000000" ? "111111" : "000000";
      for (let i = 0; i < CODE_ATTEMPTS; i++) {
        const a = await r.verify(step.challenge, bad);
        if ((a.body.details as { reason?: string } | undefined)?.reason === "locked") {
          locked = a;
          break;
        }
      }
    }
    expect(locked?.status).toBe(429);
    expect(locked?.body.message).toMatch(/Wait \d+ seconds/);
    // The password lockout is the same tracker, so signing in again waits too.
    expect((await r.signIn()).status).toBe(429);
  });

  it("refuses an expired code and lets a new one replace it after the cooldown", async () => {
    const r = await rig();
    const step = (await r.signIn()).body.secondFactor as Challenge;
    const early = await r.post("/api/sign-in/code/resend", { challenge: step.challenge });
    expect(early.status).toBe(429);
    expect(early.body).toMatchObject({ details: { reason: "cooldown" } });

    const old = r.lastCode();
    r.h.codeClockOffset = 11 * 60 * 1000;
    const expired = await r.verify(step.challenge, old);
    expect(expired.body).toMatchObject({ details: { reason: "expired" } });
    expect(expired.body.message).toMatch(/expired/);

    const resent = await r.post("/api/sign-in/code/resend", { challenge: step.challenge });
    expect(resent.status).toBe(200);
    expect(r.h.mail).toHaveLength(2);
    const fresh = r.lastCode();
    if (fresh !== old)
      expect((await r.verify(step.challenge, old)).body).toMatchObject({ details: { reason: "wrong" } });
    expect(sessionSet((await r.verify(step.challenge, fresh)).cookies)).toBe(true);
    expect(RESEND_SECONDS).toBeLessThan(60);
  });

  it("isn't asked for when an admin turns it off, or when no email can be sent", async () => {
    const r = await rig();
    r.setEnabled(false);
    const off = await r.signIn();
    expect(off.body.secondFactor).toBeUndefined();
    expect(off.res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(true);
    r.setEnabled(true);
    expect((await r.signIn()).body.secondFactor).toBeDefined();
    r.h.close();

    const noMail = await rig({ smtp: false });
    expect(noMail.h.secondFactor?.inactiveReason()).toBe("no_email");
    const plain = await noMail.signIn();
    expect(plain.body.secondFactor).toBeUndefined();
    expect(plain.res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(true);
  });

  it("confirms the email of someone joining from an invitation before signing them in", async () => {
    const r = await rig();
    const inv = createInvitation(r.h.ctx, { by: r.h.asPerson(r.owner), email: PRIYA.email, role: "member" });
    const joined = await r.post("/api/v1/invitations/accept", {
      token: inv.token,
      name: PRIYA.name,
      password: PRIYA.password,
    });
    expect(joined.status).toBe(200);
    expect(sessionSet(joined.cookies)).toBe(false);
    const step = joined.body.secondFactor as Challenge;
    expect(step).toMatchObject({ email: PRIYA.email, purpose: "verify_email" });
    expect(r.h.mail.at(-1)?.subject).toBe("Confirm your email for TurnPanel");
    expect(sessionSet((await r.verify(step.challenge, r.lastCode())).cookies)).toBe(true);
  });
});
