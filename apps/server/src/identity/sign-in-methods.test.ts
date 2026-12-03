import { randomBytes } from "node:crypto";
import type { Settings } from "@turnpanel/config";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../http/app.js";
import { requestOrigin } from "../http/origin.js";
import { Harness, PRIYA, SAM } from "./harness.js";
import { createPasswordLink, mountPasswordLink } from "./password-link.js";
import { createInvitation, createOwner, createSigninLink } from "./people.js";
import { mountSetup } from "./setup-route.js";
import { methodOff, passwordsOff, turnpanelOnly } from "./sign-in-methods.js";

/**
 * `sign_in_methods` (identity.md section 3): the server refuses every way in the organization doesn't list, with
 * `forbidden`, and only Sign in with TurnPanel also turns off owner setup on the web, passwords and their resets.
 * A sign-in link printed on the server keeps working whatever the list says, so nobody is ever locked out.
 */

type Methods = Pick<Settings, "signInMethods">;
let h: Harness | undefined;
afterEach(() => h?.close());

function rig(list: Methods["signInMethods"]) {
  const methods: Methods = { signInMethods: list };
  h = new Harness({ methods: () => methods });
  h.db.run(
    "insert into workspace (id, name, created_at) values ('wks_one', 'Acme Studio', '2026-10-01T00:00:00Z')",
  );
  const harness = h;
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    const o = requestOrigin(c.env.listener, c.env.remoteAddress, c.req.raw.headers, []);
    c.set("origin", { origin: o.origin, ip: o.ip, userAgent: c.req.header("user-agent") });
    await next();
  });
  const linkKey = randomBytes(32);
  mountSetup(
    app,
    harness.ctx,
    () => "server",
    () => methods,
  );
  mountPasswordLink(app, harness.ctx, linkKey, () => methods);
  app.onError((err) => {
    const e = err as { status?: number; code?: string; message: string };
    return Response.json({ code: e.code, message: e.message }, { status: e.status ?? 500 });
  });
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const res = await app.request(
      `https://panel.example.org${path}`,
      {
        method,
        headers: { "content-type": "application/json", "user-agent": "test-agent" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      { listener: "direct", remoteAddress: "203.0.113.9" },
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown>, res };
  };
  return { h: harness, methods, call, linkKey };
}

describe("the methods a list allows", () => {
  it("knows only-turnpanel and says what to use instead", () => {
    expect(turnpanelOnly({ signInMethods: ["turnpanel"] })).toBe(true);
    expect(turnpanelOnly({ signInMethods: ["turnpanel", "passkey"] })).toBe(false);
    expect(turnpanelOnly({ signInMethods: undefined })).toBe(false);
    expect(methodOff({ signInMethods: ["passkey", "turnpanel"] }, "password")).toBe(
      "This organization doesn't sign in with an email and password. Sign in with a passkey or TurnPanel.",
    );
    expect(passwordsOff({ signInMethods: ["password"] })).toBeUndefined();
    expect(passwordsOff({ signInMethods: ["turnpanel"] })).toMatch(/turnpanel signin-link <email>/);
  });
});

describe("Better Auth's own ways in", () => {
  it("are all accepted by default", async () => {
    const r = rig(undefined);
    await createOwner(r.h.ctx, SAM);
    expect((await r.h.signIn(SAM.email, SAM.password)).status).toBe(200);
  });

  it("refuse a password, a password change and a passkey when only TurnPanel is listed", async () => {
    const r = rig(["turnpanel"]);
    await createOwner(r.h.ctx, SAM);
    const password = await r.h.signIn(SAM.email, SAM.password);
    expect(password.status).toBe(403);
    expect(await password.json()).toMatchObject({
      code: "SIGN_IN_METHOD_OFF",
      message: expect.stringContaining("only with TurnPanel"),
    });
    expect(password.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(false);
    for (const [path, body] of [
      ["/email-otp/send-verification-otp", { email: SAM.email, type: "sign-in" }],
      ["/sign-in/email-otp", { email: SAM.email, otp: "123456" }],
      ["/email-otp/send-verification-otp", { email: SAM.email, type: "forget-password" }],
      ["/change-password", { currentPassword: SAM.password, newPassword: "a brand new password 1" }],
      ["/passkey/verify-authentication", { response: {} }],
    ] as const) {
      const res = await r.h.post(path, body);
      expect(res.status, path).toBe(403);
    }
    // No code went out.
    expect(r.h.mail).toEqual([]);
  });

  it("refuse only what isn't listed", async () => {
    const r = rig(["password", "turnpanel"]);
    await createOwner(r.h.ctx, SAM);
    expect((await r.h.signIn(SAM.email, SAM.password)).status).toBe(200);
    const code = await r.h.post("/email-otp/send-verification-otp", { email: SAM.email, type: "sign-in" });
    expect(code.status).toBe(403);
    expect(((await code.json()) as { message: string }).message).toBe(
      "This organization doesn't sign in with an emailed code. Sign in with an email and password or TurnPanel.",
    );
  });
});

describe("with only Sign in with TurnPanel", () => {
  it("turns owner setup on the web off, and says so before anything is typed", async () => {
    const r = rig(["turnpanel"]);
    expect((await r.call("GET", "/api/v1/setup")).body).toMatchObject({ needsOwner: true, web: false });
    const made = await r.call("POST", "/api/v1/setup", SAM);
    expect(made.status).toBe(403);
    expect(made.body.message).toMatch(/turnpanel setup/);
    expect(r.h.db.get("select 1 as x from people")).toBeUndefined();
    expect((await rig(undefined).call("GET", "/api/v1/setup")).body).toMatchObject({ web: true });
  });

  it("accepts an invitation only with TurnPanel, never with a password", async () => {
    const r = rig(["turnpanel"]);
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const inv = createInvitation(r.h.ctx, { by: r.h.asPerson(owner), email: PRIYA.email, role: "member" });
    const res = await r.call("POST", "/api/v1/invitations/accept", {
      token: inv.token,
      name: PRIYA.name,
      password: PRIYA.password,
    });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/Continue with TurnPanel account/);
    expect(r.h.db.get("select accepted_at from invitations")).toEqual({ accepted_at: null });
  });

  it("refuses password links, which would set a password nobody can use", async () => {
    const r = rig(["turnpanel"]);
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const { token } = await createPasswordLink(r.h.ctx, r.linkKey, owner);
    const res = await r.call("POST", "/api/v1/password-link", { token, password: "a brand new password 1" });
    expect(res.status).toBe(403);
    expect(res.body.message).toMatch(/no passwords/);
  });

  it("still signs someone in with a link printed on the server, so the list can never lock everyone out", async () => {
    const r = rig(["turnpanel"]);
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const { token } = createSigninLink(r.h.ctx, owner);
    const res = await r.call("POST", "/api/v1/sign-in-link", { token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ personId: owner });
    expect(res.res.headers.getSetCookie().some((c) => c.includes("session_token"))).toBe(true);
  });
});

describe("accepting an invitation with a password", () => {
  it("answers where to go next: the first invited space, or home when it named none", async () => {
    const r = rig(undefined);
    const owner = (await createOwner(r.h.ctx, SAM)).personId;
    const inv = createInvitation(r.h.ctx, {
      by: r.h.asPerson(owner),
      email: PRIYA.email,
      role: "member",
      spaces: [{ spaceId: "spc_one", role: "member" }],
    });
    const preview = await r.call("GET", `/api/v1/invitations/preview?token=${encodeURIComponent(inv.token)}`);
    expect(preview.body).toMatchObject({ email: PRIYA.email, spaces: ["One"] });
    const res = await r.call("POST", "/api/v1/invitations/accept", {
      token: inv.token,
      name: PRIYA.name,
      password: PRIYA.password,
    });
    expect(res.status).toBe(200);
    expect(res.body.next).toBe("/spaces/spc_one");

    const plain = createInvitation(r.h.ctx, {
      by: r.h.asPerson(owner),
      email: "lee@example.org",
      role: "member",
    });
    const home = await r.call("POST", "/api/v1/invitations/accept", {
      token: plain.token,
      name: "Lee Park",
      password: PRIYA.password,
    });
    expect(home.body.next).toBe("/");
  });
});
