import { ApiError, type AuditRecordInput, type workspaceTools } from "@turnpanel/api";
import type { IdentityContext } from "./people.js";

/**
 * The TurnPanel account linked to a person (identity.md section 3.1): an `identities` row with provider
 * `turnpanel` and the account's id as subject. An account links to at most one person and a person has at most one
 * account; the primary key and a partial unique index are the backstop, and the checks here say why in words.
 */

type TurnpanelLink = workspaceTools.TurnpanelLink;

export const TURNPANEL_PROVIDER = "turnpanel";

export interface TurnpanelAccount {
  userId: string;
  email: string;
  name: string;
}

interface Row {
  user_id: string;
  subject: string;
  label: string | null;
  linked_at: string | null;
}

const NONE: TurnpanelLink = { linked: false, email: null, name: null, linkedAt: null };

/** The label holds the account's email and name as JSON, so the card can say "Linked to <email>". */
export function turnpanelLabel(a: TurnpanelAccount): string {
  return JSON.stringify({ email: a.email, name: a.name });
}
const labelOf = turnpanelLabel;

/**
 * Whether a TurnPanel account's email is the invited one (identity.md section 6): the same after Unicode NFC and
 * ignoring case, so "Lee@Example.org" and a decomposed "é" still match while any other address does not.
 */
export function sameEmail(a: string, b: string): boolean {
  const norm = (e: string) => e.trim().normalize("NFC").toLowerCase().normalize("NFC");
  return norm(a) !== "" && norm(a) === norm(b);
}

function readLabel(label: string | null): { email: string | null; name: string | null } {
  try {
    const v = JSON.parse(label ?? "{}") as { email?: unknown; name?: unknown };
    return {
      email: typeof v.email === "string" ? v.email : null,
      name: typeof v.name === "string" ? v.name : null,
    };
  } catch {
    return { email: null, name: null };
  }
}

export function turnpanelLinkOf(ctx: IdentityContext, personId: string): TurnpanelLink {
  const row = ctx.db.get<Row>(
    "select user_id, subject, label, linked_at from identities where user_id = ? and provider = ?",
    [personId, TURNPANEL_PROVIDER],
  );
  if (!row) return NONE;
  return { linked: true, ...readLabel(row.label), linkedAt: row.linked_at };
}

/** The TurnPanel account id a person is linked to, if any. */
export function linkedSubjectOf(ctx: IdentityContext, personId: string): string | undefined {
  return ctx.db.get<{ subject: string }>(
    "select subject from identities where user_id = ? and provider = ?",
    [personId, TURNPANEL_PROVIDER],
  )?.subject;
}

/** The active person a TurnPanel account is linked to, if any. A removed person's link is gone with them. */
export function personLinkedTo(ctx: IdentityContext, accountUserId: string): string | undefined {
  return ctx.db.get<{ user_id: string }>(
    `select i.user_id from identities i join people p on p.user_id = i.user_id
     where i.provider = ? and i.subject = ? and p.removed_at is null`,
    [TURNPANEL_PROVIDER, accountUserId],
  )?.user_id;
}

type Actor = AuditRecordInput["actor"];

/** Why a link can't be made, in plain words, or undefined when it can. */
export function linkProblem(
  ctx: IdentityContext,
  personId: string,
  account: Pick<TurnpanelAccount, "userId">,
): string | undefined {
  const holder = personLinkedTo(ctx, account.userId);
  if (holder && holder !== personId)
    return "That TurnPanel account is already linked to someone else in this organization. They can unlink it from their profile, or an admin can remove it.";
  const own = ctx.db.get<{ subject: string }>(
    "select subject from identities where user_id = ? and provider = ?",
    [personId, TURNPANEL_PROVIDER],
  );
  if (own && own.subject !== account.userId)
    return "You already have a TurnPanel account linked. Unlink it from your profile first.";
  return undefined;
}

/**
 * Links the account to the person. The audit event is written first, so a link never exists without its record.
 * Linking the same account again changes nothing.
 */
export function linkTurnpanel(
  ctx: IdentityContext,
  input: { personId: string; account: TurnpanelAccount; actor: Actor; how: "profile" | "connect" | "setup" },
): void {
  if (!ctx.db.get("select 1 as x from people where user_id = ? and removed_at is null", [input.personId]))
    throw new ApiError("not_found", "That person isn't in the organization.");
  const problem = linkProblem(ctx, input.personId, input.account);
  if (problem) throw new ApiError("conflict", problem);
  ctx.db.transaction(() => {
    const present = ctx.db.get(
      "select 1 as x from identities where user_id = ? and provider = ? and subject = ?",
      [input.personId, TURNPANEL_PROVIDER, input.account.userId],
    );
    ctx.audit.record({
      actor: input.actor,
      action: "turnpanel_account.linked",
      outcome: "success",
      target: { type: "person", id: input.personId },
      details: { how: input.how, ...(present ? { alreadyLinked: true } : {}) },
    });
    if (present) {
      ctx.db.run("update identities set label = ? where user_id = ? and provider = ?", [
        labelOf(input.account),
        input.personId,
        TURNPANEL_PROVIDER,
      ]);
      return;
    }
    ctx.db.run(
      "insert into identities (user_id, provider, subject, label, linked_at) values (?, ?, ?, ?, ?)",
      [
        input.personId,
        TURNPANEL_PROVIDER,
        input.account.userId,
        labelOf(input.account),
        (ctx.now ? ctx.now() : new Date()).toISOString(),
      ],
    );
  });
}

/** Removes the link. Returns false when there was none. */
export function unlinkTurnpanel(ctx: IdentityContext, input: { personId: string; actor: Actor }): boolean {
  return ctx.db.transaction(() => {
    if (!turnpanelLinkOf(ctx, input.personId).linked) return false;
    ctx.audit.record({
      actor: input.actor,
      action: "turnpanel_account.unlinked",
      outcome: "success",
      target: { type: "person", id: input.personId },
      details: { by: input.actor.id === input.personId ? "self" : "admin" },
    });
    ctx.db.run("delete from identities where user_id = ? and provider = ?", [
      input.personId,
      TURNPANEL_PROVIDER,
    ]);
    return true;
  });
}

/**
 * After a workspace admin connects a TurnPanel account, links that account to them (identity.md section 3.1) unless
 * it is linked to someone else here or they already have another one. Skipping is quiet: an audit note, no error.
 */
export function linkConnectingAdmin(
  ctx: IdentityContext,
  input: { personId: string; account: TurnpanelAccount },
): void {
  const actor: Actor = { type: "person", id: input.personId, via: "session" };
  if (!ctx.db.get("select 1 as x from people where user_id = ? and removed_at is null", [input.personId]))
    return;
  const problem = linkProblem(ctx, input.personId, input.account);
  if (problem) {
    ctx.audit.record({
      actor,
      action: "turnpanel_account.link_skipped",
      outcome: "success",
      target: { type: "person", id: input.personId },
      details: {
        how: "connect",
        reason: personLinkedTo(ctx, input.account.userId) ? "linked_elsewhere" : "has_link",
      },
    });
    return;
  }
  linkTurnpanel(ctx, { ...input, actor, how: "connect" });
}
