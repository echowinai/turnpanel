import { ApiClient } from "./client.js";
import type { Ctx } from "./context.js";
import { resolveCredential } from "./credentials.js";
import { deviceSignIn } from "./device.js";
import { UsageError } from "./errors.js";
import { credentialStore } from "./session.js";

const CLIENT_ID = "turnpanel-cli";

/** `turnpanel login`: the device flow (identity.md). The person approves the code in the browser. */
export async function login(
  ctx: Ctx,
  urlFlag: string | undefined,
): Promise<{ url: string; storage: string }> {
  const target = urlFlag ?? ctx.env.url ?? (await resolveCredential(ctx.env, credentialStore(ctx))).url;
  try {
    new URL(target);
  } catch {
    throw new UsageError(`"${target}" isn't a web address. Try --url http://host:7337.`);
  }
  const url = target.replace(/\/+$/, "");
  const client = new ApiClient(url, undefined, ctx.version, ctx.deps.fetch);

  const accessToken = await deviceSignIn(ctx, client, CLIENT_ID, "sign in", "turnpanel login");
  const storage = await credentialStore(ctx).save(url, accessToken);
  return { url, storage };
}

export async function logout(ctx: Ctx): Promise<boolean> {
  return credentialStore(ctx).clear();
}
