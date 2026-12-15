import { createHash, randomBytes } from "node:crypto";
import {
  ApiError,
  type AuditRecordInput,
  newId,
  type Principal,
  type SpaceRole,
  spaceRole,
  type WorkspaceRole,
} from "@turnpanel/api";
import { z } from "zod";
import { UNNAMED_ORGANIZATION } from "../nodes/bootstrap.js";
import type { AuditRecorder } from "../registry/registry.js";
import { actorFor } from "../registry/registry.js";
import type { Database } from "../storage/database.js";
import { logoUrl } from "../workspace-settings/logo.js";
import type { TurnpanelAuth } from "./auth.js";
import type { EmailSecondFactor } from "./email-second-factor.js";
import { assertPasswordAllowed } from "./passwords.js";
import {
  linkTurnpanel,
  personLinkedTo,
  TURNPANEL_PROVIDER,
  type TurnpanelAccount,
  turnpanelLabel,
} from "./turnpanel-link.js";

/**
 * People, invitations, setup links and removal, over the cluster directory (identity.md §2, §6).
 * Better Auth owns users, passwords and sessions; this file owns who is a person here and in what
 * role, and keeps "exactly one owner" true: the partial unique index in the schema is the backstop,
 * and every function here checks first so the caller gets a useful message.
 */

export interface IdentityContext {
  db: Database;
  auth: TurnpanelAuth;
  audit: AuditRecorder;
  now?: () => Date;
  /** The emailed code after a password, and for joining with an unchecked email (identity.md section 3.2). */
  secondFactor?: EmailSecondFactor;
  /** Called after sessions of this person were revoked, so their open streams end too (ticket #213). */
  sessionsEnded?: (personId: string) => void;
}

const HOUR = 3600 * 1000;
export const SETUP_LINK_TTL_MS = 24 * HOUR;
export const SIGNIN_LINK_TTL_MS = HOUR;
export const INVITATION_TTL_MS = 7 * 24 * HOUR;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

const clock = (ctx: IdentityContext) => (ctx.now ? ctx.now() : new Date());
const iso = (d: Date) => d.toISOString();

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Eight lowercase base32 characters, unique among people (data-schemas.md §2). */
function newShortId(db: Database): string {
  for (let i = 0; i < 20; i++) {
    const bytes = randomBytes(8);
    const id = Array.from(bytes, (b) => BASE32[b % 32]).join("");
    if (!db.get("select 1 as x from people where short_id = ?", [id])) return id;
  }
  throw new Error(
    "Couldn't find an unused short id after 20 tries; this should be impossible, so report it.",
  );
}

function by(p: Principal | undefined): AuditRecordInput["actor"] {
  return p ? actorFor(p) : { type: "system", id: "system" };
}

function ownerExists(db: Database): boolean {
  return db.get("select 1 as x from people where role = 'owner'") !== undefined;
}

function insertPerson(
  ctx: IdentityContext,
  userId: string,
  role: WorkspaceRole,
  at: string,
  email: string,
): void {
  ctx.db.run("insert into people (user_id, role, short_id, created_at) values (?, ?, ?, ?)", [
    userId,
    role,
    newShortId(ctx.db),
    at,
  ]);
  ctx.db.run("insert into identities (user_id, provider, subject) values (?, 'local', ?)", [userId, userId]);
  // Keeps the admin plugin's own role column in step; the people table stays the source of truth.
  ctx.db.run(`update "user" set role = ? where id = ?`, [role, userId]);
  void email;
}

/** Creates the Better Auth user (and its password, when given). Sign-up over HTTP is off, so this is the way in. */
async function createUser(
  ctx: IdentityContext,
  input: { name: string; email: string; password?: string | undefined; emailVerified?: boolean },
): Promise<string> {
  const context = await ctx.auth.$context;
  const email = input.email.trim().toLowerCase();
  if (ctx.db.get(`select 1 as x from "user" where email = ?`, [email])) {
    throw new ApiError(
      "conflict",
      `Someone with the email ${email} already has an account. Sign in instead.`,
    );
  }
  const user = await context.internalAdapter.createUser({
    email,
    name: input.name.trim() || email,
    emailVerified: input.emailVerified === true,
  });
  if (input.password !== undefined) {
    await context.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await context.password.hash(input.password),
    });
  }
  return user.id;
}

async function discardUser(ctx: IdentityContext, userId: string): Promise<void> {
  try {
    await (await ctx.auth.$context).internalAdapter.deleteUser(userId);
  } catch {
    // The original error is the one worth reporting; a leftover user without a person row can't sign in.
  }
}

// ---- setup links --------------------------------------------------------

export function createSetupLink(ctx: IdentityContext): { token: string; expiresAt: string } {
  const token = newToken();
  const now = clock(ctx);
  const expiresAt = iso(new Date(now.getTime() + SETUP_LINK_TTL_MS));
  ctx.db.run("insert into setup_links (token_hash, created_at, expires_at) values (?, ?, ?)", [
    hashToken(token),
    iso(now),
    expiresAt,
  ]);
  return { token, expiresAt };
}

/** Uses a setup link up. False when it is unknown, used or expired. Single use even under a race. */
export function consumeSetupLink(ctx: IdentityContext, token: string): boolean {
  const now = iso(clock(ctx));
  return (
    ctx.db.run(
      "update setup_links set used_at = ? where token_hash = ? and used_at is null and expires_at > ?",
      [now, hashToken(token), now],
    ).changes === 1
  );
}

// ---- sign-in links -------------------------------------------------------

/**
 * A one-time sign-in link for a person (identity.md section 6), printed on the node by `turnpanel setup` and
 * `turnpanel signin-link`: shell access to the node vouches for it, as for `turnpanel users reset`, so it signs in
 * from anywhere. Valid for an hour; only its hash is kept.
 */
export function createSigninLink(
  ctx: IdentityContext,
  personId: string,
): { token: string; expiresAt: string } {
  const token = newToken();
  const now = clock(ctx);
  const expiresAt = iso(new Date(now.getTime() + SIGNIN_LINK_TTL_MS));
  ctx.db.run("insert into signin_links (token_hash, person_id, created_at, expires_at) values (?, ?, ?, ?)", [
    hashToken(token),
    personId,
    iso(now),
    expiresAt,
  ]);
  return { token, expiresAt };
}

/** Uses a sign-in link up: whose it was, or undefined when it is unknown, used or expired. Single use under a race. */
export function consumeSigninLink(ctx: IdentityContext, token: string): string | undefined {
  const now = iso(clock(ctx));
  const hash = hashToken(token);
  const row = ctx.db.get<{ person_id: string }>("select person_id from signin_links where token_hash = ?", [
    hash,
  ]);
  if (!row) return undefined;
  const used = ctx.db.run(
    "update signin_links set used_at = ? where token_hash = ? and used_at is null and expires_at > ?",
    [now, hash, now],
  );
  return used.changes === 1 ? row.person_id : undefined;
}

const BAD_LINK =
  "That setup link is not valid. It may have expired or been used; run `turnpanel setup-link` for a new one.";

export interface CreateOwnerInput {
  name: string;
  email: string;
  /** The owner's password. Left out only with `turnpanel`. */
  password?: string;
  /**
   * The TurnPanel account to link the owner to instead of a password (`turnpanel setup --owner-turnpanel`,
   * identity.md section 6): they sign in with TurnPanel, as after linking it on their profile.
   */
  turnpanel?: Pick<TurnpanelAccount, "userId">;
  /** When the install is headless the wizard is reached with a setup link, which is used up here. */
  setupToken?: string;
}

/**
 * TurnPanel Personal's one person (editions.md section 0): the owner, made the first time this computer opens it,
 * with no password and no sign-in method of their own. Returns the existing owner when there is one. The name is the
 * computer's user name until they change it; the email is a placeholder Better Auth needs, never used to send mail.
 */
export async function personalOwner(ctx: IdentityContext, name: string): Promise<string> {
  const found = ctx.db.get<{ user_id: string }>(
    "select user_id from people where role = 'owner' and removed_at is null",
  );
  if (found) return found.user_id;
  const userId = await createUser(ctx, { name: name.trim() || "You", email: "you@personal.invalid" });
  try {
    ctx.db.transaction(() => {
      insertPerson(ctx, userId, "owner", iso(clock(ctx)), "you@personal.invalid");
      ctx.audit.record({
        actor: { type: "person", id: userId },
        action: "person.joined",
        outcome: "success",
        target: { type: "person", id: userId },
        details: { role: "owner", personal: true },
      });
    });
  } catch (error) {
    await discardUser(ctx, userId);
    // Two first requests at once: the other one made the owner.
    const again = ctx.db.get<{ user_id: string }>(
      "select user_id from people where role = 'owner' and removed_at is null",
    );
    if (again) return again.user_id;
    throw error;
  }
  return userId;
}

/** Makes the first person the owner. Refused once an owner exists. */
export async function createOwner(
  ctx: IdentityContext,
  input: CreateOwnerInput,
): Promise<{ personId: string }> {
  if (ownerExists(ctx.db)) {
    throw new ApiError(
      "conflict",
      "This organization already has an owner. Sign in, or ask the owner for an invitation.",
    );
  }
  if (input.password !== undefined) assertPasswordAllowed(input.password);
  else if (!input.turnpanel)
    throw new ApiError("invalid_input", "Give the owner a password, or a TurnPanel account to sign in with.");
  const now = iso(clock(ctx));
  if (
    input.setupToken !== undefined &&
    !ctx.db.get(
      "select 1 as x from setup_links where token_hash = ? and used_at is null and expires_at > ?",
      [hashToken(input.setupToken), now],
    )
  ) {
    throw new ApiError("forbidden", BAD_LINK);
  }
  const userId = await createUser(ctx, input);
  try {
    ctx.db.transaction(() => {
      if (input.setupToken !== undefined && !consumeSetupLink(ctx, input.setupToken))
        throw new ApiError("forbidden", BAD_LINK);
      insertPerson(ctx, userId, "owner", now, input.email);
      ctx.audit.record({
        actor: { type: "person", id: userId },
        action: "person.joined",
        outcome: "success",
        target: { type: "person", id: userId },
        details: { role: "owner", ...(input.turnpanel ? { turnpanel: true } : {}) },
      });
      // In the same transaction, so an owner made to sign in with TurnPanel never exists without the link.
      if (input.turnpanel)
        linkTurnpanel(ctx, {
          personId: userId,
          account: {
            userId: input.turnpanel.userId,
            email: input.email.trim().toLowerCase(),
            name: input.name,
          },
          actor: { type: "system", id: "system", via: "cli" },
          how: "setup",
        });
    });
  } catch (error) {
    await discardUser(ctx, userId);
    if (error instanceof ApiError) throw error;
    if (ownerExists(ctx.db)) {
      throw new ApiError(
        "conflict",
        "This organization already has an owner. Sign in, or ask the owner for an invitation.",
      );
    }
    throw error;
  }
  return { personId: userId };
}

// ---- invitations --------------------------------------------------------

const invitedSpaces = z.array(z.object({ spaceId: z.string().min(1), role: spaceRole }));
export type InvitedSpaces = z.infer<typeof invitedSpaces>;

export interface CreateInvitationInput {
  by: Principal;
  email: string;
  role: Exclude<WorkspaceRole, "owner">;
  spaces?: InvitedSpaces;
}

export function createInvitation(
  ctx: IdentityContext,
  input: CreateInvitationInput,
): { id: string; token: string; expiresAt: string } {
  const email = input.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) {
    throw new ApiError(
      "invalid_input",
      `"${input.email}" doesn't look like an email address. Check it and try again.`,
    );
  }
  if (
    ctx.db.get(
      `select 1 as x from "user" u join people p on p.user_id = u.id where u.email = ? and p.removed_at is null`,
      [email],
    )
  ) {
    throw new ApiError("conflict", `${email} is already a member of this organization.`);
  }
  const spaces = invitedSpaces.parse(input.spaces ?? []);
  for (const s of spaces) {
    const space = ctx.db.get<{ kind: string; name: string }>("select kind, name from spaces where id = ?", [
      s.spaceId,
    ]);
    if (!space) {
      throw new ApiError(
        "not_found",
        `There is no space ${s.spaceId} to invite ${email} into. Pick an existing space.`,
      );
    }
    if (space.kind === "director")
      throw new ApiError(
        "forbidden",
        `${space.name} is someone's Director space, and nobody can be invited into one.`,
      );
    // Computer and local spaces run on the host: only workspace admins reach them (identity.md).
    if ((space.kind === "local" || space.kind === "super") && input.role !== "admin") {
      throw new ApiError(
        "forbidden",
        `${space.name} runs directly on the computer, so only organization admins can be in it. Invite ${email} as an admin, or leave that space out.`,
      );
    }
  }
  const token = newToken();
  const now = clock(ctx);
  const id = newId("invitation");
  const expiresAt = iso(new Date(now.getTime() + INVITATION_TTL_MS));
  ctx.db.transaction(() => {
    ctx.db.run(
      "insert into invitations (id, email, role, spaces, token_hash, created_by, created_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        email,
        input.role,
        JSON.stringify(spaces),
        hashToken(token),
        input.by.personId ?? "",
        iso(now),
        expiresAt,
      ],
    );
    ctx.audit.record({
      actor: by(input.by),
      action: "person.invited",
      outcome: "success",
      target: { type: "invitation", id, name: email },
      details: { role: input.role, spaces: spaces.length },
    });
  });
  return { id, token, expiresAt };
}

export interface InviteRow {
  id: string;
  email: string;
  role: Exclude<WorkspaceRole, "owner">;
  spaces: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  inviter_name: string | null;
}

/** Invitations nobody has accepted yet, newest first. Expired ones stay listed so an admin can resend them. */
export function pendingInvitations(ctx: IdentityContext): InviteRow[] {
  return ctx.db.all<InviteRow>(
    `select i.id, i.email, i.role, i.spaces, i.created_by, i.created_at, i.expires_at, u.name as inviter_name
     from invitations i left join "user" u on u.id = i.created_by
     where i.accepted_at is null order by i.created_at desc`,
  );
}

function openInvitation(ctx: IdentityContext, inviteId: string): InviteRow {
  const row = pendingInvitations(ctx).find((i) => i.id === inviteId);
  if (!row) {
    throw new ApiError(
      "not_found",
      "That invitation doesn't exist any more. It may have been accepted or cancelled.",
    );
  }
  return row;
}

/** Gives a pending invitation a new link and a new 7 days; the old link stops working. */
export function renewInvitation(
  ctx: IdentityContext,
  input: { by: Principal; inviteId: string },
): { id: string; email: string; token: string; expiresAt: string } {
  const row = openInvitation(ctx, input.inviteId);
  const token = newToken();
  const expiresAt = iso(new Date(clock(ctx).getTime() + INVITATION_TTL_MS));
  ctx.db.transaction(() => {
    ctx.audit.record({
      actor: by(input.by),
      action: "person.invited",
      outcome: "success",
      target: { type: "invitation", id: row.id, name: row.email },
      details: { role: row.role, resent: true },
    });
    ctx.db.run("update invitations set token_hash = ?, expires_at = ? where id = ? and accepted_at is null", [
      hashToken(token),
      expiresAt,
      row.id,
    ]);
  });
  return { id: row.id, email: row.email, token, expiresAt };
}

export function revokeInvitation(ctx: IdentityContext, input: { by: Principal; inviteId: string }): void {
  const row = openInvitation(ctx, input.inviteId);
  ctx.db.transaction(() => {
    ctx.audit.record({
      actor: by(input.by),
      action: "person.invitation_revoked",
      outcome: "success",
      target: { type: "invitation", id: row.id, name: row.email },
    });
    ctx.db.run("delete from invitations where id = ? and accepted_at is null", [row.id]);
  });
}

/** Changes the caller's own name or photo (`image` null removes it). */
export function updateProfile(
  ctx: IdentityContext,
  input: { by: Principal; personId: string; name?: string; image?: string | null },
): void {
  ctx.db.transaction(() => {
    activePerson(ctx.db, input.personId);
    const now = iso(clock(ctx));
    if (input.name !== undefined)
      ctx.db.run(`update "user" set name = ?, "updatedAt" = ? where id = ?`, [
        input.name,
        now,
        input.personId,
      ]);
    if (input.image !== undefined)
      ctx.db.run(`update "user" set image = ?, "updatedAt" = ? where id = ?`, [
        input.image,
        now,
        input.personId,
      ]);
    ctx.audit.record({
      actor: by(input.by),
      action: "person.profile_changed",
      outcome: "success",
      target: { type: "person", id: input.personId },
      details: { name: input.name !== undefined, photo: input.image !== undefined },
    });
  });
}

export interface AcceptInvitationInput {
  /** The link's token; or `invitationId`, for an invitation TurnPanel sign-in matched by its email (below). */
  token?: string;
  invitationId?: string;
  name: string;
  /** Without one the person signs in with an emailed code or a passkey added after the first sign-in. */
  password?: string;
  /**
   * Accepted with TurnPanel (identity.md section 6): the account TurnPanel's service proved, whose email the caller
   * has already matched to the invitation's. It becomes the new person's linked identity, in the same transaction.
   */
  turnpanel?: TurnpanelAccount;
}

interface InvitationRow {
  id: string;
  email: string;
  role: Exclude<WorkspaceRole, "owner">;
  spaces: string;
  expires_at: string;
  accepted_at: string | null;
  created_by: string;
}

/**
 * The organization's name (one row in `workspace`) for the pages and emails that greet people with it, or null
 * while nobody has named it: "Join Organization" says less than "Join TurnPanel".
 */
export function organizationName(ctx: IdentityContext): string | null {
  const name = ctx.db.get<{ name: string }>("select name from workspace limit 1")?.name;
  return name && name !== UNNAMED_ORGANIZATION ? name : null;
}

/** An invitation the token (or, from TurnPanel sign-in, the id) opens, refused in the same words accepting it would be. */
function usableInvitation(ctx: IdentityContext, token: string, by: "token" | "id" = "token"): InvitationRow {
  const now = iso(clock(ctx));
  const row =
    by === "id"
      ? ctx.db.get<InvitationRow>("select * from invitations where id = ?", [token])
      : ctx.db.get<InvitationRow>("select * from invitations where token_hash = ?", [hashToken(token)]);
  if (!row)
    throw new ApiError(
      "not_found",
      "That invitation link isn't valid. Ask the person who invited you for a new one.",
    );
  if (row.accepted_at)
    throw new ApiError(
      "conflict",
      "That invitation has already been used. Sign in, or ask for a new invitation.",
    );
  if (row.expires_at <= now)
    throw new ApiError(
      "forbidden",
      "That invitation has expired. Ask the person who invited you for a new one.",
    );
  return row;
}

/**
 * What the invitation page shows before anything is accepted: the organization, who invited them and the email it
 * was sent to. Only the link's holder learns it, the token being the credential (identity.md section 6).
 */
export function previewInvitation(
  ctx: IdentityContext,
  token: string,
): {
  organization: string | null;
  logoUrl: string | null;
  email: string;
  invitedBy: string | null;
  spaces: string[];
} {
  const row = usableInvitation(ctx, token);
  const inviter = ctx.db.get<{ name: string }>('select name from "user" where id = ?', [row.created_by]);
  return {
    organization: organizationName(ctx),
    logoUrl: logoUrl(ctx.db),
    email: row.email,
    invitedBy: inviter?.name ?? null,
    spaces: existingSpaces(ctx, invitedSpaces.parse(JSON.parse(row.spaces))).map((s) => s.name),
  };
}

/** The invited spaces that are still open, in the order the admin chose them, with their names. */
function existingSpaces(ctx: IdentityContext, spaces: InvitedSpaces): { id: string; name: string }[] {
  return spaces.flatMap((s) => {
    const space = ctx.db.get<{ name: string }>(
      "select name from spaces where id = ? and archived_at is null",
      [s.spaceId],
    );
    return space ? [{ id: s.spaceId, name: space.name }] : [];
  });
}

/**
 * Where a person who just accepted an invitation lands (identity.md section 6): the first invited space, so the link
 * leads into what they were invited to, or `fallback` (the home page) when the invitation named no space.
 */
export function landingAfterJoin(spaceId: string | undefined, fallback: string): string {
  return spaceId && fallback === "/" ? `/spaces/${encodeURIComponent(spaceId)}` : fallback;
}

/**
 * The newest invitation to this email that can still be accepted, for TurnPanel sign-in (identity.md section 6): an
 * invited person who signs in with the TurnPanel account of the invited email joins as if they had opened the link.
 * TurnPanel's service verified that email, the same proof accepting from the link relies on. Found 2026-11-13: on a
 * TurnPanel Cloud computer, where TurnPanel is the only way in, someone invited who went to Sign in instead of
 * the email's link was refused as not linked, with no other way to sign in to link.
 */
export function pendingInvitationFor(ctx: IdentityContext, email: string): string | undefined {
  const now = iso(clock(ctx));
  return ctx.db.get<{ id: string }>(
    "select id from invitations where lower(email) = lower(?) and accepted_at is null and expires_at > ? order by created_at desc limit 1",
    [email.trim(), now],
  )?.id;
}

export async function acceptInvitation(
  ctx: IdentityContext,
  input: AcceptInvitationInput,
): Promise<{ personId: string; spaceId?: string }> {
  const now = iso(clock(ctx));
  const row =
    input.invitationId !== undefined
      ? usableInvitation(ctx, input.invitationId, "id")
      : usableInvitation(ctx, input.token ?? "");
  if (input.password !== undefined) assertPasswordAllowed(input.password);

  const spaces = invitedSpaces.parse(JSON.parse(row.spaces));
  const account = input.turnpanel;
  if (account && personLinkedTo(ctx, account.userId))
    throw new ApiError(
      "conflict",
      "That TurnPanel account already belongs to someone in this organization. Sign in with it instead.",
    );
  const userId = await createUser(ctx, {
    name: input.name,
    email: row.email,
    password: input.password,
    // TurnPanel's service verified the email, and the caller checked it is the invited one.
    ...(account ? { emailVerified: true } : {}),
  });
  try {
    ctx.db.transaction(() => {
      // The claim is the single-use gate; a second, simultaneous accept finds no row to update.
      const claimed = ctx.db.run(
        "update invitations set accepted_at = ? where id = ? and accepted_at is null",
        [now, row.id],
      );
      if (claimed.changes !== 1)
        throw new ApiError(
          "conflict",
          "That invitation has already been used. Sign in, or ask for a new invitation.",
        );
      insertPerson(ctx, userId, row.role, now, row.email);
      if (account) {
        ctx.audit.record({
          actor: { type: "person", id: userId },
          action: "turnpanel_account.linked",
          outcome: "success",
          target: { type: "person", id: userId },
          details: { how: "invitation", invitation: row.id },
        });
        ctx.db.run(
          "insert into identities (user_id, provider, subject, label, linked_at) values (?, ?, ?, ?, ?)",
          [userId, TURNPANEL_PROVIDER, account.userId, turnpanelLabel(account), now],
        );
      }
      for (const s of spaces) {
        ctx.db.run(
          "insert into space_members (space_id, user_id, role, added_by, added_at) values (?, ?, ?, ?, ?) on conflict do nothing",
          [s.spaceId, userId, s.role, row.created_by, now],
        );
      }
      ctx.audit.record({
        actor: { type: "person", id: userId },
        action: "person.joined",
        outcome: "success",
        target: { type: "person", id: userId },
        details: { role: row.role, invitation: row.id, ...(account ? { how: "turnpanel" } : {}) },
      });
    });
  } catch (error) {
    await discardUser(ctx, userId);
    throw error;
  }
  const first = existingSpaces(ctx, spaces)[0];
  return { personId: userId, ...(first ? { spaceId: first.id } : {}) };
}

// ---- roles, ownership, removal ------------------------------------------

function activePerson(db: Database, personId: string): { role: WorkspaceRole } {
  const p = db.get<{ role: WorkspaceRole }>(
    "select role from people where user_id = ? and removed_at is null",
    [personId],
  );
  if (!p)
    throw new ApiError(
      "not_found",
      "There is no such person in this organization. Check the id and try again.",
    );
  return p;
}

export function setRole(
  ctx: IdentityContext,
  input: { by: Principal; personId: string; role: Exclude<WorkspaceRole, "owner"> },
): void {
  ctx.db.transaction(() => {
    const person = activePerson(ctx.db, input.personId);
    if (person.role === "owner") {
      throw new ApiError(
        "conflict",
        "The owner's role can't be changed. Transfer ownership to another admin first.",
      );
    }
    if ((input.role as string) === "owner") {
      throw new ApiError(
        "conflict",
        "An organization has exactly one owner. Use transfer ownership instead.",
      );
    }
    ctx.audit.record({
      actor: by(input.by),
      action: "person.role_changed",
      outcome: "success",
      target: { type: "person", id: input.personId },
      details: { from: person.role, to: input.role },
    });
    ctx.db.run("update people set role = ? where user_id = ?", [input.role, input.personId]);
    ctx.db.run(`update "user" set role = ? where id = ?`, [input.role, input.personId]);
  });
}

/** The owner hands the workspace to an admin and becomes one themselves. Exactly one owner before and after. */
export function transferOwnership(ctx: IdentityContext, input: { by: Principal; toPersonId: string }): void {
  ctx.db.transaction(() => {
    const owner = ctx.db.get<{ user_id: string }>(
      "select user_id from people where role = 'owner' and removed_at is null",
    );
    if (!owner || owner.user_id !== input.by.personId) {
      throw new ApiError("forbidden", "Only the owner can transfer ownership. Ask the owner to do it.");
    }
    const target = activePerson(ctx.db, input.toPersonId);
    if (target.role !== "admin") {
      throw new ApiError(
        "conflict",
        "Ownership can only go to an admin. Make them an admin first, then transfer.",
      );
    }
    ctx.audit.record({
      actor: by(input.by),
      action: "owner.transferred",
      outcome: "success",
      target: { type: "person", id: input.toPersonId },
      details: { from: owner.user_id, to: input.toPersonId },
    });
    // The old owner steps down first so the one-owner index is never violated.
    ctx.db.run("update people set role = 'admin' where user_id = ?", [owner.user_id]);
    ctx.db.run("update people set role = 'owner' where user_id = ?", [input.toPersonId]);
    ctx.db.run(`update "user" set role = 'admin' where id = ?`, [owner.user_id]);
    ctx.db.run(`update "user" set role = 'owner' where id = ?`, [input.toPersonId]);
  });
}

/**
 * Ends a person's access at once, in one transaction: sessions, keys and passkeys are deleted, space
 * memberships go, the account is barred from signing in and its email is freed for a new invitation.
 * The people row stays (with `removed_at`) so audit history keeps its names (identity.md §2). Linux
 * users, homes and automations are the spaces module's to clean up once an admin confirms.
 */
export function removePerson(
  ctx: IdentityContext,
  input: { by: Principal; personId: string },
): { sessions: number; keys: number } {
  return ctx.db.transaction(() => {
    const person = activePerson(ctx.db, input.personId);
    if (person.role === "owner") {
      throw new ApiError(
        "conflict",
        "The owner can't be removed. Transfer ownership to another admin first.",
      );
    }
    const actor = by(input.by);
    const target = { type: "person", id: input.personId } as const;
    const keys = ctx.db.all<{ id: string }>(`select id from apikey where "referenceId" = ?`, [
      input.personId,
    ]);
    const sessions =
      ctx.db.get<{ n: number }>(`select count(*) as n from "session" where "userId" = ?`, [input.personId])
        ?.n ?? 0;
    // Audit first: if the log can't be written, nothing is removed.
    for (const k of keys) {
      ctx.audit.record({
        actor,
        action: "key.revoked",
        outcome: "success",
        target: { type: "key", id: k.id },
        details: { reason: "person_removed" },
      });
    }
    ctx.audit.record({
      actor,
      action: "session.revoked",
      outcome: "success",
      target,
      details: { count: sessions, reason: "person_removed" },
    });
    ctx.audit.record({ actor, action: "person.removed", outcome: "success", target });

    ctx.db.run(`delete from "session" where "userId" = ?`, [input.personId]);
    ctx.db.run(`delete from apikey where "referenceId" = ?`, [input.personId]);
    ctx.db.run(`delete from passkey where "userId" = ?`, [input.personId]);
    ctx.db.run(`delete from "deviceCode" where "userId" = ?`, [input.personId]);
    ctx.db.run(`delete from space_members where user_id = ?`, [input.personId]);
    ctx.db.run("update people set removed_at = ? where user_id = ?", [iso(clock(ctx)), input.personId]);
    ctx.db.run(
      `update "user" set banned = 1, "banReason" = 'removed', email = ?, "updatedAt" = ? where id = ?`,
      [`removed-${input.personId}@removed.invalid`, iso(clock(ctx)), input.personId],
    );
    ctx.db.run(`delete from account where "userId" = ?`, [input.personId]);
    // A linked TurnPanel account goes with the person, so it can be linked to someone else (identity.md section 3.1).
    ctx.db.run("delete from identities where user_id = ? and provider = 'turnpanel'", [input.personId]);
    return { sessions, keys: keys.length };
  });
}

// ---- sessions by id -----------------------------------------------------

export interface SessionInfo {
  id: string;
  createdAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
}

/** A person's live sessions, by id. Tokens are never shown: the stored value is only a hash. */
export function listSessions(db: Database, personId: string, now: Date = new Date()): SessionInfo[] {
  return db.all<SessionInfo>(
    `select id, "createdAt", "expiresAt", "ipAddress", "userAgent" from "session" where "userId" = ? and "expiresAt" > ? order by "createdAt" desc`,
    [personId, now.toISOString()],
  );
}

/** Revokes one session, or every one but `keep` when `all` is set. Returns how many ended. */
export function revokeSessions(
  ctx: IdentityContext,
  /** `by` is left out when the server's shell asks (`turnpanel sessions revoke`), recorded as the system. */
  input: { by?: Principal; personId: string; sessionId?: string; keepSessionId?: string },
): number {
  const n = ctx.db.transaction(() => {
    const where = input.sessionId
      ? [`"userId" = ? and id = ?`, [input.personId, input.sessionId]]
      : [`"userId" = ? and id is not ?`, [input.personId, input.keepSessionId ?? null]];
    const n =
      ctx.db.get<{ n: number }>(
        `select count(*) as n from "session" where ${where[0] as string}`,
        where[1] as string[],
      )?.n ?? 0;
    if (n === 0) return 0;
    ctx.audit.record({
      actor: by(input.by),
      action: "session.revoked",
      outcome: "success",
      target: { type: "person", id: input.personId },
      details: { count: n },
    });
    ctx.db.run(`delete from "session" where ${where[0] as string}`, where[1] as string[]);
    return n;
  });
  if (n > 0) ctx.sessionsEnded?.(input.personId);
  return n;
}

// ---- resolving a proven identity (editions.md §3) ------------------------

export interface ProvenIdentity {
  provider: string;
  subject: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  groups?: string[];
}

/** "A verified @acme.com email joins as member", kept as data and evaluated only for verified emails. */
export interface JoinRule {
  domain: string;
  role: Exclude<WorkspaceRole, "owner" | "admin">;
  spaces?: { spaceId: string; role: SpaceRole }[];
}

export type SignInResolution =
  | { kind: "person"; personId: string }
  /** A person with this verified email exists; link the identity once they confirm it is theirs. */
  | { kind: "confirm_link"; personId: string }
  | { kind: "joined"; personId: string }
  | { kind: "refused"; reason: string };

export async function resolveSignIn(
  ctx: IdentityContext,
  identity: ProvenIdentity,
  joinRules: readonly JoinRule[] = [],
): Promise<SignInResolution> {
  const linked = ctx.db.get<{ user_id: string; removed_at: string | null }>(
    "select i.user_id, p.removed_at from identities i join people p on p.user_id = i.user_id where i.provider = ? and i.subject = ?",
    [identity.provider, identity.subject],
  );
  if (linked) {
    return linked.removed_at
      ? {
          kind: "refused",
          reason: "This person was removed from the organization. Ask an admin for a new invitation.",
        }
      : { kind: "person", personId: linked.user_id };
  }
  const email = identity.email.trim().toLowerCase();
  if (identity.emailVerified) {
    const match = ctx.db.get<{ id: string; removed_at: string | null }>(
      `select u.id, p.removed_at from "user" u join people p on p.user_id = u.id where u.email = ?`,
      [email],
    );
    if (match) {
      return match.removed_at
        ? {
            kind: "refused",
            reason: "This person was removed from the organization. Ask an admin for a new invitation.",
          }
        : { kind: "confirm_link", personId: match.id };
    }
    const domain = email.split("@")[1] ?? "";
    const rule = joinRules.find((r) => r.domain.toLowerCase() === domain);
    if (rule) {
      const userId = await createUser(ctx, { name: identity.name ?? email, email });
      const now = iso(clock(ctx));
      try {
        ctx.db.transaction(() => {
          insertPerson(ctx, userId, rule.role, now, email);
          ctx.db.run("insert into identities (user_id, provider, subject) values (?, ?, ?)", [
            userId,
            identity.provider,
            identity.subject,
          ]);
          for (const s of rule.spaces ?? []) {
            ctx.db.run(
              "insert into space_members (space_id, user_id, role, added_by, added_at) values (?, ?, ?, null, ?) on conflict do nothing",
              [s.spaceId, userId, s.role, now],
            );
          }
          ctx.audit.record({
            actor: { type: "person", id: userId },
            action: "person.joined",
            outcome: "success",
            target: { type: "person", id: userId },
            details: { role: rule.role, provider: identity.provider, rule: rule.domain },
          });
        });
      } catch (error) {
        await discardUser(ctx, userId);
        throw error;
      }
      return { kind: "joined", personId: userId };
    }
  }
  return {
    kind: "refused",
    reason: identity.emailVerified
      ? `${email} isn't a member of this organization. Ask an admin to invite you.`
      : "The sign-in provider didn't confirm your email address, so it can't be matched to a person. Verify it there, or ask an admin to invite you.",
  };
}

/** Links an identity to a person after they confirmed it is theirs (the `confirm_link` answer). */
export function linkIdentity(
  ctx: IdentityContext,
  personId: string,
  identity: Pick<ProvenIdentity, "provider" | "subject">,
): void {
  activePerson(ctx.db, personId);
  ctx.db.run("insert into identities (user_id, provider, subject) values (?, ?, ?) on conflict do nothing", [
    personId,
    identity.provider,
    identity.subject,
  ]);
}
