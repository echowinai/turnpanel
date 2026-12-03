import { ApiError } from "@turnpanel/api";
import { ApiClient } from "./client.js";
import type { Ctx } from "./context.js";
import { CredentialStore, resolveCredential } from "./credentials.js";

export function credentialStore(ctx: Ctx): CredentialStore {
  return new CredentialStore({ home: ctx.env.home, platform: ctx.deps.platform, run: ctx.deps.run });
}

/** A client for the server and credential this run should use (cli.md §1). */
export async function resolveClient(
  ctx: Ctx,
  opts: { needsSignIn: boolean; url?: string },
): Promise<ApiClient> {
  const cred = await resolveCredential(ctx.env, credentialStore(ctx), opts.url);
  if (opts.needsSignIn && !cred.token) {
    throw new ApiError(
      "unauthenticated",
      "You're not signed in. Run `turnpanel login`, or set TURNPANEL_TOKEN.",
    );
  }
  return new ApiClient(cred.url, cred.token, ctx.version, ctx.deps.fetch);
}
