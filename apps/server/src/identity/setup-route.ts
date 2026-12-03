import { userInfo } from "node:os";
import { ApiError, settingsTools } from "@turnpanel/api";
import type { Settings } from "@turnpanel/config";
import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../http/app.js";
import {
  acceptInvitation,
  consumeSigninLink,
  createOwner,
  type IdentityContext,
  landingAfterJoin,
  personalOwner,
  previewInvitation,
} from "./people.js";
import { passwordsOff, turnpanelOnly } from "./sign-in-methods.js";
import { startSession, withCookies } from "./start-session.js";

const setupBody = z.object({
  name: z.string().min(1).max(120),
  email: z.email(),
  password: z.string(),
  setupToken: z.string().optional(),
  /** Server only: what invitations will call the organization. Left as it is when not given. */
  organization: settingsTools.organizationName.optional(),
});

const signinLinkBody = z.object({ token: z.string().min(1) });

const BAD_SIGNIN_LINK =
  "That sign-in link isn't valid. It may have expired or been used; run `turnpanel signin-link <email>` on the server for a new one.";

const acceptBody = z.object({
  token: z.string().min(1),
  name: z.string().min(1).max(120),
  password: z.string().optional(),
});

function ownerExists(ctx: IdentityContext): boolean {
  return Boolean(ctx.db.get("select 1 as x from people where role = 'owner' and removed_at is null"));
}

export const PERSONAL_HAS_NO_PEOPLE =
  "TurnPanel Personal is for one person, so it has no invitations. For a team, use TurnPanel Server, free on your own servers, or TurnPanel Cloud.";

/** The name Personal's one person starts with: the computer's own user name, capitalised. */
function displayName(): string {
  try {
    const name = userInfo().username.trim();
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : "You";
  } catch {
    return "You";
  }
}

/**
 * Owner setup, the wizard's first step (identity.md §6). On the machine itself
 * no link is needed; from anywhere else the one-time setup link's token is.
 * Setup, an accepted invitation and a sign-in link each end signed in: what
 * they checked vouches for the person more than a password would, and a
 * a second sign-in would only ask the same person again (identity.md §6).
 */
function ownerWithoutPassword(ctx: IdentityContext): boolean {
  return (
    ctx.db.get(
      `select 1 as x from people p where p.role = 'owner' and p.removed_at is null
       and not exists (select 1 from "account" a where a."userId" = p.user_id and a."providerId" = 'credential')`,
    ) !== undefined
  );
}

export function mountSetup(
  app: Hono<AppEnv>,
  ctx: IdentityContext,
  variant: () => "personal" | "server" = () => "server",
  /** The organization's `sign_in_methods` (identity.md section 3); every method when left out. */
  methods: () => Pick<Settings, "signInMethods"> = () => ({ signInMethods: undefined }),
): void {
  // The variant is here as well as in machine.get because the welcome page comes before there is an account
  // to ask machine.get with (editions.md section 0).
  // `ownerMadeElsewhere`: the owner has no password, so the wizard's owner page (which always sets one) didn't make
  // them; `turnpanel setup --owner-turnpanel` did, and the wizard leaves that page out (screens.md section 3.2).
  // `web` is false when owner setup on the web is off: with only Sign in with TurnPanel the owner is made on the
  // server (`turnpanel setup`), never by whoever opens the page first.
  app.get("/api/v1/setup", (c) =>
    c.json({
      needsOwner: !ownerExists(ctx),
      ownerMadeElsewhere: ownerWithoutPassword(ctx),
      variant: variant(),
      web: !turnpanelOnly(methods()),
    }),
  );

  /**
   * TurnPanel Personal on this computer: no sign-in at all (editions.md section 0, decided 2026-10-30). The first
   * call makes the one person; every call from this computer gets them a session. Anywhere else is refused: from
   * another device Personal is reached only through Sign in with TurnPanel.
   */
  app.post("/api/v1/personal/session", async (c) => {
    if (variant() !== "personal")
      throw new ApiError("not_found", "This organization isn't TurnPanel Personal.");
    if (c.get("origin").origin !== "local") {
      throw new ApiError(
        "forbidden",
        "TurnPanel Personal opens without sign-in only on the computer it runs on. From another device, sign in with TurnPanel.",
      );
    }
    const personId = await personalOwner(ctx, displayName());
    withCookies(c, await startSession(ctx.auth, c, personId));
    return c.json({ personId });
  });

  app.post("/api/v1/setup", async (c) => {
    if (variant() === "personal") {
      throw new ApiError(
        "forbidden",
        "TurnPanel Personal has no accounts: open it on the computer it runs on and you're in.",
      );
    }
    if (turnpanelOnly(methods()))
      throw new ApiError(
        "forbidden",
        "This organization signs in only with TurnPanel, so its owner is set up on the server with `turnpanel setup`, not here.",
      );
    const parsed = setupBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      throw new ApiError("invalid_input", "Give a name, an email address and a password.");
    }
    const { origin } = c.get("origin");
    if (origin !== "local" && !parsed.data.setupToken) {
      throw new ApiError(
        "forbidden",
        "Setting up from another machine needs the setup link the server printed. Run `turnpanel setup-link` on the server for a fresh one.",
      );
    }
    const { personId } = await createOwner(ctx, {
      name: parsed.data.name,
      email: parsed.data.email,
      password: parsed.data.password,
      ...(origin !== "local" ? { setupToken: parsed.data.setupToken } : {}),
    });
    // Made with the owner, after createOwner has checked the setup link: before it, anyone could rename it.
    if (parsed.data.organization) ctx.db.run("update workspace set name = ?", [parsed.data.organization]);
    withCookies(c, await startSession(ctx.auth, c, personId));
    return c.json({ personId });
  });

  /** The page behind a sign-in link printed on the node posts here: the one-time token is the credential. */
  app.post("/api/v1/sign-in-link", async (c) => {
    if (c.get("origin").origin === "internal") {
      throw new ApiError("not_found", "Sign-in links can't be used from inside a space.");
    }
    const parsed = signinLinkBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError("invalid_input", "Give the sign-in link's token.");
    const personId = consumeSigninLink(ctx, parsed.data.token);
    if (!personId) throw new ApiError("forbidden", BAD_SIGNIN_LINK);
    try {
      withCookies(c, await startSession(ctx.auth, c, personId));
    } catch {
      throw new ApiError(
        "forbidden",
        "That person can't sign in. They may have been removed from the organization.",
      );
    }
    return c.json({ personId });
  });

  /** The invitation page asks first what it is joining: the organization's name, the inviter and the email. */
  app.get("/api/v1/invitations/preview", (c) => {
    if (variant() === "personal") throw new ApiError("forbidden", PERSONAL_HAS_NO_PEOPLE);
    const token = c.req.query("token");
    if (!token) throw new ApiError("invalid_input", "Give the invitation token.");
    return c.json(previewInvitation(ctx, token));
  });

  /** The page behind an invitation link posts here: the one-time token is the credential. */
  app.post("/api/v1/invitations/accept", async (c) => {
    if (variant() === "personal") throw new ApiError("forbidden", PERSONAL_HAS_NO_PEOPLE);
    if (c.get("origin").origin === "internal") {
      throw new ApiError("not_found", "Invitations can't be accepted from inside a space.");
    }
    // With only Sign in with TurnPanel, an invitation is accepted with TurnPanel (`purpose=accept_invite`), which
    // also proves the invited email; a password, where passwords aren't used, would never sign anyone in.
    if (turnpanelOnly(methods()))
      throw new ApiError(
        "forbidden",
        "This organization signs in only with TurnPanel. Use Continue with TurnPanel account on the invitation page.",
      );
    const parsed = acceptBody.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      throw new ApiError("invalid_input", "Give the invitation token, a name and a password.");
    }
    const noPasswords = passwordsOff(methods());
    if (parsed.data.password && noPasswords) throw new ApiError("forbidden", noPasswords);
    const { personId, spaceId } = await acceptInvitation(ctx, {
      token: parsed.data.token,
      name: parsed.data.name,
      ...(parsed.data.password ? { password: parsed.data.password } : {}),
    });
    // The page goes to `next`: the first invited space, so the link leads into what the person was invited to.
    const next = landingAfterJoin(spaceId, "/");
    // Joining with an email nobody has checked yet takes the emailed code first (identity.md section 3.2): the
    // person exists now, and the code step signs them in.
    if (ctx.secondFactor?.needsVerifiedEmail(personId)) {
      const email = ctx.db.get<{ email: string }>(`select email from "user" where id = ?`, [personId])?.email;
      if (email) {
        const o = c.get("origin");
        const secondFactor = await ctx.secondFactor.begin({ id: personId, email }, "verify_email", {
          ip: o.ip,
          userAgent: c.req.header("user-agent"),
        });
        return c.json({ personId, next, secondFactor });
      }
    }
    withCookies(c, await startSession(ctx.auth, c, personId));
    return c.json({ personId, next });
  });
}
