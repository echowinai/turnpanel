import { ApiError, githubTools } from "@turnpanel/api";
import type { Hono } from "hono";
import type { AppEnv } from "../http/app.js";
import { type AuditRecorder, actorFor, type ToolRegistry } from "../registry/registry.js";
import type { SavedAccounts } from "../saved-accounts/store.js";
import type { GithubAccounts } from "./accounts.js";
import type { GithubCli } from "./cli.js";
import type { GithubClient } from "./client.js";
import type { GithubSelections } from "./selection.js";

/** Internal credential delivery to native git/gh, deliberately absent from MCP and the tool registry. */
export function mountGithubCredential(
  app: Hono<AppEnv>,
  deps: {
    registry: ToolRegistry;
    accounts: GithubAccounts;
    client: GithubClient;
    savedAccounts?: SavedAccounts;
    selections?: GithubSelections;
    cli?: GithubCli;
    audit?: AuditRecorder;
    resolveToken?(spaceId: string, personId: string): { secretId: string; value: string } | undefined;
  },
): void {
  app.get("/api/v1/github/avatar/:accountId", async (c) => {
    const principal = c.get("principal");
    if (!principal?.personId) throw new ApiError("unauthenticated", "Sign in first.");
    await deps.registry.call({
      principal,
      tool: "github.accounts",
      input: {},
      requestId: c.get("requestId"),
    });
    const meta = deps.savedAccounts?.metadata(principal.personId, "github", c.req.param("accountId"));
    if (typeof meta?.avatarUrl !== "string")
      throw new ApiError("not_found", "No GitHub avatar is available.");
    try {
      const avatar = await deps.client.avatar(meta.avatarUrl);
      c.header("Content-Type", avatar.type);
      c.header("Cache-Control", "private, max-age=300");
      c.header("X-Content-Type-Options", "nosniff");
      return c.body(new Uint8Array(avatar.bytes));
    } catch {
      throw new ApiError("unavailable", "GitHub avatar is unavailable.");
    }
  });
  app.post("/api/v1/github/credential", async (c) => {
    const principal = c.get("principal");
    if (!principal?.personId) throw new ApiError("unauthenticated", "Sign in first.");
    if (principal.caller !== "job" && principal.caller !== "run")
      throw new ApiError("forbidden", "Native GitHub credentials require a live job or run.");
    // The broker still owns access, including job lifetime, membership and credential scope.
    await deps.registry.call({ principal, tool: "github.status", input: {}, requestId: c.get("requestId") });
    if (deps.client.unavailable()) throw new ApiError("unavailable", "GitHub access is switched off.");
    const parsed = githubTools.githubCredentialInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) throw new ApiError("invalid_input", "Invalid GitHub credential request.");
    const input = parsed.data;
    if (input.host && input.host !== deps.client.host())
      throw new ApiError("forbidden", "That GitHub host is not configured.");
    const personId = principal.personId;
    const current = deps.accounts.token(personId);
    const spaceId = deps.registry.impliedSpace(principal);
    const bindingId = spaceId ? deps.selections?.accountId(spaceId, personId) : undefined;
    const selection = spaceId ? deps.selections?.resolve(spaceId, personId) : undefined;
    const defaultId = deps.savedAccounts?.activeId(personId, "github");
    let token = selection ?? (deps.resolveToken && spaceId ? deps.resolveToken(spaceId, personId) : current);
    let chosenId = selection ? bindingId : token?.secretId === current?.secretId ? defaultId : undefined;
    const ownerId = selection?.ownerId ?? personId;
    const accountToken = !selection && token?.secretId === current?.secretId;
    const fresh = async (candidate: { secretId: string; value: string }, accountId: string | undefined) => {
      const meta = accountId ? deps.savedAccounts?.metadata(ownerId, "github", accountId) : undefined;
      if (meta?.host && meta.host !== deps.client.host())
        throw new ApiError("forbidden", "Reconnect this account for the configured GitHub host.");
      if (meta?.method === "device" && typeof meta.cliSecretId === "string") {
        if (!deps.cli) throw new ApiError("unavailable", "GitHub CLI credential refresh is unavailable.");
        return { secretId: candidate.secretId, value: await deps.cli.refresh(ownerId, meta.cliSecretId) };
      }
      return candidate;
    };
    if (token) token = await fresh(token, chosenId);
    // Explicit space bindings always win. Repository-owner hints apply only to the member's default.
    const target =
      accountToken &&
      input.owner &&
      deps.savedAccounts
        ?.list(personId, "github")
        .items.find((a) => a.accountLabel?.toLowerCase() === input.owner?.toLowerCase());
    if (target && !target.active) {
      const bytes = deps.savedAccounts?.keptCredential(personId, "github", target.id);
      if (bytes) {
        token = await fresh({ secretId: target.id, value: Buffer.from(bytes).toString("utf8") }, target.id);
        chosenId = target.id;
      }
    }
    if (accountToken && token && input.repository && !target && deps.savedAccounts) {
      const items = deps.savedAccounts.list(personId, "github").items;
      if (items.length > 1 && !(await deps.client.canAccess(token.value, input.repository))) {
        for (const item of items) {
          const bytes = deps.savedAccounts.keptCredential(personId, "github", item.id);
          if (!bytes) continue;
          const candidate = await fresh(
            { secretId: item.id, value: Buffer.from(bytes).toString("utf8") },
            item.id,
          );
          if (await deps.client.canAccess(candidate.value, input.repository)) {
            token = candidate;
            chosenId = item.id;
            break;
          }
        }
      }
    }
    if (!token) throw new ApiError("unauthenticated", "Connect GitHub in Integrations.");
    // An account or binding changed while gh or GitHub was answering. Never deliver a stale selection.
    if (
      (spaceId && bindingId !== deps.selections?.accountId(spaceId, personId)) ||
      (accountToken && defaultId !== deps.savedAccounts?.activeId(personId, "github")) ||
      (chosenId && !deps.savedAccounts?.list(ownerId, "github").items.some((a) => a.id === chosenId))
    )
      throw new ApiError("conflict", "The GitHub account changed. Retry the command.");
    deps.accounts.rememberToken(principal.personId, token.value);
    deps.audit?.record({
      actor: actorFor(principal),
      action: "secret.delivered",
      outcome: "success",
      target: { type: "secret", id: token.secretId, name: "GH_TOKEN" },
      details: { mode: "native_github" },
    });
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    return c.json({ token: token.value });
  });
}
