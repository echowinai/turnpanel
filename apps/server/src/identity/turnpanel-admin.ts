import { type IdentityContext, revokeSessions } from "./people.js";
import { personLinkedTo, unlinkTurnpanel } from "./turnpanel-link.js";

/**
 * What the server's shell does about a TurnPanel account (cli.md section 3): `turnpanel sessions revoke` and
 * `turnpanel identities unlink --turnpanel-user <userId>`, which a TurnPanel Cloud computer's fleet agent runs when
 * the account is banned, deleted or signs out everywhere (cloud.md section 5.4). Each answers undefined when nobody
 * here is linked to the account.
 */

function nameOf(ctx: IdentityContext, personId: string): string {
  const row = ctx.db.get<{ name: string; email: string }>(`select "name", email from "user" where id = ?`, [
    personId,
  ]);
  return row ? `${row.name} (${row.email})` : personId;
}

/** Ends every session of the person linked to the account, recorded as the system's doing. */
export function revokeTurnpanelSessions(
  ctx: IdentityContext,
  userId: string,
): { name: string; count: number } | undefined {
  const personId = personLinkedTo(ctx, userId);
  if (!personId) return undefined;
  return { name: nameOf(ctx, personId), count: revokeSessions(ctx, { personId }) };
}

/** Removes the account's link; the person stays, and can only be removed or invited again to sign in with it. */
export function unlinkTurnpanelUser(ctx: IdentityContext, userId: string): { name: string } | undefined {
  const personId = personLinkedTo(ctx, userId);
  if (!personId) return undefined;
  const name = nameOf(ctx, personId);
  unlinkTurnpanel(ctx, { personId, actor: { type: "system", id: "system", via: "cli" } });
  return { name };
}
