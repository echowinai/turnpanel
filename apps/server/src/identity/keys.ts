import { ApiError, type AuditRecordInput, type KeyScope, keyScope, type Principal } from "@turnpanel/api";
import { z } from "zod";
import { actorFor } from "../registry/registry.js";
import type { IdentityContext } from "./people.js";

/**
 * API keys (api.md §3): Better Auth stores and hashes the key; this adds the scope and the spaces a
 * key is limited to, in `api_key_scopes`. Better Auth's own create, update and delete routes are
 * switched off so a key can never exist without its scope row.
 */

export const keySpaces = z.union([z.literal("all"), z.array(z.string().min(1))]);
export type KeySpaces = z.infer<typeof keySpaces>;

const actor = (p: Principal): AuditRecordInput["actor"] => actorFor(p);

export interface CreateKeyInput {
  by: Principal;
  personId: string;
  name: string;
  scope: KeyScope;
  spaces: KeySpaces;
  /** Seconds. Omit for the default of 90 days. */
  expiresInSeconds?: number;
}

/** The secret is returned once; only a hash is kept. */
export async function createKey(
  ctx: IdentityContext,
  input: CreateKeyInput,
): Promise<{ id: string; key: string; expiresAt: string | null }> {
  const scope = keyScope.parse(input.scope);
  const spaces = keySpaces.parse(input.spaces);
  if (!ctx.db.get("select 1 as x from people where user_id = ? and removed_at is null", [input.personId])) {
    throw new ApiError(
      "not_found",
      "There is no such person in this organization, so a key can't be made for them.",
    );
  }
  if (Array.isArray(spaces)) {
    for (const id of spaces) {
      if (!ctx.db.get("select 1 as x from spaces where id = ?", [id])) {
        throw new ApiError("not_found", `There is no space ${id} to limit the key to. Pick existing spaces.`);
      }
    }
  }
  const created = await ctx.auth.api.createApiKey({
    body: {
      name: input.name,
      userId: input.personId,
      ...(input.expiresInSeconds !== undefined ? { expiresIn: input.expiresInSeconds } : {}),
    },
  });
  try {
    ctx.db.transaction(() => {
      ctx.db.run("insert into api_key_scopes (key_id, scope, space_ids) values (?, ?, ?)", [
        created.id,
        scope,
        JSON.stringify(spaces),
      ]);
      ctx.audit.record({
        actor: actor(input.by),
        action: "key.created",
        outcome: "success",
        target: { type: "key", id: created.id, name: input.name },
        details: { person: input.personId, scope, spaces: spaces === "all" ? "all" : spaces.length },
      });
    });
  } catch (error) {
    ctx.db.run(`delete from apikey where id = ?`, [created.id]);
    throw error;
  }
  const expiresAt = created.expiresAt ? new Date(created.expiresAt).toISOString() : null;
  return { id: created.id, key: created.key, expiresAt };
}

export function revokeKey(ctx: IdentityContext, input: { by: Principal; keyId: string }): void {
  ctx.db.transaction(() => {
    if (!ctx.db.get(`select 1 as x from apikey where id = ?`, [input.keyId])) {
      throw new ApiError("not_found", "There is no such key. It may already have been revoked.");
    }
    ctx.audit.record({
      actor: actor(input.by),
      action: "key.revoked",
      outcome: "success",
      target: { type: "key", id: input.keyId },
    });
    ctx.db.run(`delete from apikey where id = ?`, [input.keyId]);
  });
}
