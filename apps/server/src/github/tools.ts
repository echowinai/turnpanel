import { ApiError, githubTools } from "@turnpanel/api";
import type { CallContext, ToolRegistry } from "../registry/registry.js";
import type { SavedAccounts } from "../saved-accounts/store.js";
import type { GithubAccounts } from "./accounts.js";
import { type GithubClient, GithubError } from "./client.js";
import type { GithubDeviceFlow } from "./device.js";
import type { GithubSelections } from "./selection.js";

export interface GithubToolsDeps {
  accounts: GithubAccounts;
  client: GithubClient;
  /** A person's several GitHub accounts: a token that adds one moves the one in use aside first. */
  savedAccounts?: SavedAccounts;
  selections?: GithubSelections;
  device?: GithubDeviceFlow;
  forgetCli?: (personId: string, secretId: string) => void;
  requestSignIn?: (
    ctx: CallContext,
    state: import("zod").z.infer<typeof githubTools.githubDeviceState>,
  ) => void;
}

/** The `github.*` tools (secrets.md §6): a person's own GitHub token for git and gh in every job they start. */
export function registerGithubTools(registry: ToolRegistry, deps: GithubToolsDeps): void {
  const personOf = (ctx: CallContext): string => {
    const id = ctx.principal.personId;
    if (!id) throw new ApiError("unauthenticated", "Sign in first.");
    return id;
  };

  const spaceOf = (ctx: CallContext): string => {
    if (!ctx.spaceId) throw new ApiError("invalid_input", "Choose a space first.");
    return ctx.spaceId;
  };
  registry.implement(githubTools.githubAccountsList, async (_input, ctx) => {
    const personId = personOf(ctx);
    const items = deps.savedAccounts?.list(personId, "github").items ?? [];
    return {
      host: deps.client.host(),
      deviceAvailable: (await deps.device?.available()) ?? false,
      items: items.map((item) => {
        const meta = deps.savedAccounts?.metadata(personId, "github", item.id) ?? {};
        return {
          id: item.id,
          name: item.name,
          login: String(meta.login ?? item.accountLabel ?? ""),
          host: typeof meta.host === "string" ? meta.host : deps.client.host(),
          avatarUrl:
            typeof meta.avatarUrl === "string"
              ? `/api/v1/github/avatar/${encodeURIComponent(item.id)}`
              : null,
          method: meta.method === "device" ? ("device" as const) : ("token" as const),
          scopes: Array.isArray(meta.scopes)
            ? meta.scopes.filter((s): s is string => typeof s === "string")
            : null,
          expiresAt: typeof meta.expiresAt === "string" ? meta.expiresAt : null,
          active: item.active,
        };
      }),
    };
  });
  registry.implement(
    githubTools.githubSelectionGet,
    (_input, ctx) => deps.selections?.get(spaceOf(ctx), personOf(ctx)) ?? { accountId: null, shared: false },
  );
  registry.implement(githubTools.githubSelectionSet, (input, ctx) => {
    if (!deps.selections) throw new ApiError("unavailable", "GitHub selection is unavailable.");
    deps.selections.set(spaceOf(ctx), personOf(ctx), input.accountId, input.shared);
    ctx.audit({
      action: "github.selection_changed",
      outcome: "success",
      target: { type: "space", id: ctx.spaceId ?? "" },
    });
    return deps.selections.get(spaceOf(ctx), personOf(ctx));
  });
  registry.implement(githubTools.githubDeviceStart, async (input, ctx) => {
    if (!deps.device) throw new ApiError("unavailable", "GitHub device sign-in is not configured.");
    const state = await deps.device.start(
      personOf(ctx),
      spaceOf(ctx),
      input.newAccount ?? true,
      input.accountId,
    );
    if (ctx.principal.caller === "job") deps.requestSignIn?.(ctx, state);
    return state;
  });
  registry.implement(githubTools.githubDeviceStatus, (input, ctx) => {
    if (!deps.device) throw new ApiError("unavailable", "GitHub device sign-in is not configured.");
    return deps.device.get(personOf(ctx), spaceOf(ctx), input.id);
  });
  registry.implement(githubTools.githubDeviceCancel, (input, ctx) => {
    deps.device?.cancel(personOf(ctx), spaceOf(ctx), input.id);
    return { ok: true as const };
  });

  registry.implement(githubTools.githubAccountTool, (input, ctx) => {
    const me = personOf(ctx);
    const personId = input.personId ?? me;
    const own = personId === me;
    const row = deps.accounts.get(personId);
    return {
      signedIn: row !== undefined,
      scopes: own ? (row?.scopes ?? null) : null,
      expiresAt: own ? (row?.expiresAt ?? null) : null,
      availableInJob: own && row !== undefined && !deps.client.unavailable(),
      warnings: own && row ? githubWarnings(row.scopes) : [],
      // Who GitHub knows them as is the person's own business: an admin sees only that there is a sign-in.
      login: own ? (row?.login ?? null) : null,
      name: own ? (row?.name ?? null) : null,
      signedInAt: row?.signedInAt ?? null,
      unavailable: deps.client.unavailable() ?? null,
    };
  });

  registry.implement(githubTools.githubStatus, (_input, ctx) => {
    const personId = ctx.principal.personId;
    const meta = personId && ctx.spaceId ? deps.selections?.metadata(ctx.spaceId, personId) : undefined;
    const row = meta
      ? {
          login: typeof meta.login === "string" ? meta.login : null,
          name: typeof meta.name === "string" ? meta.name : null,
          signedInAt: null,
          scopes: Array.isArray(meta.scopes)
            ? meta.scopes.filter((s): s is string => typeof s === "string")
            : null,
          expiresAt: typeof meta.expiresAt === "string" ? meta.expiresAt : null,
        }
      : personId
        ? deps.accounts.get(personId)
        : undefined;
    return {
      signedIn: row !== undefined && row.login !== null,
      login: row?.login ?? null,
      name: row?.name ?? null,
      signedInAt: row?.signedInAt ?? null,
      scopes: row?.scopes ?? null,
      expiresAt: row?.expiresAt ?? null,
      availableInJob: row !== undefined && row.login !== null && !deps.client.unavailable(),
      warnings: row ? githubWarnings(row.scopes) : [],
      unavailable: deps.client.unavailable() ?? null,
    };
  });

  registry.implement(githubTools.githubUseToken, async (input, ctx) => {
    const personId = personOf(ctx);
    const token = input.token.trim();
    const user = await deps.client.user(token).catch((err: unknown) => {
      if (!(err instanceof GithubError))
        throw new ApiError("internal", "Couldn't check the token with GitHub.");
      throw new ApiError(
        err.reason === "invalid_token"
          ? "invalid_input"
          : err.reason === "unavailable"
            ? "unavailable_in_air_gap"
            : "unavailable",
        err.message,
      );
    });
    if (input.accountId) {
      const meta = deps.savedAccounts?.metadata(personId, "github", input.accountId);
      if (!meta || meta.id !== user.id || (meta.host && meta.host !== user.host))
        throw new ApiError(
          "invalid_input",
          "Sign in to the same GitHub account to reconnect it. Use Add account for a different login.",
        );
      deps.savedAccounts?.replace(personId, "github", input.accountId, {
        bytes: Buffer.from(token),
        accountLabel: user.login,
        meta: { ...user },
      });
    } else {
      let previousCli: string | undefined;
      if (!input.newAccount && deps.savedAccounts) {
        const activeId = deps.savedAccounts.activeId(personId, "github");
        if (activeId) {
          const previous = deps.savedAccounts.metadata(personId, "github", activeId);
          if (typeof previous.cliSecretId === "string") previousCli = previous.cliSecretId;
        }
      }
      const stashed = input.newAccount ? deps.savedAccounts?.stashActive(personId, "github") : undefined;
      try {
        deps.accounts.save({ personId, token, user });
        if (previousCli) deps.forgetCli?.(personId, previousCli);
      } catch (err) {
        if (stashed) deps.savedAccounts?.unstash(stashed);
        throw err;
      }
    }
    ctx.audit({
      action: "github.signed_in",
      outcome: "success",
      target: { type: "github_account", id: personId },
    });
    return { login: user.login };
  });

  registry.implement(githubTools.githubSignOut, (input, ctx) => {
    const me = personOf(ctx);
    // The broker has already required an organization admin for someone else's (githubSignOut.accessFor).
    const personId = input.personId ?? me;
    // Signing out forgets every GitHub account the person keeps, not only the one in use.
    const forgot = deps.savedAccounts?.forget(personId, "github") ?? 0;
    if (!deps.accounts.remove(personId) && forgot === 0) {
      throw new ApiError("not_found", "There is no GitHub sign-in to sign out of.");
    }
    ctx.audit({
      action: "github.signed_out",
      outcome: "success",
      target: { type: "github_account", id: personId },
      details: personId !== me ? { personId } : {},
    });
    return { signedOut: true as const };
  });
}

/** Fine-grained token permissions are not reported by /user: never infer scopes from an absent header. */
export function githubWarnings(scopes: string[] | null): string[] {
  return scopes === null
    ? [
        "GitHub did not report scopes. For a fine-grained token, check Contents and Pull requests read and write for the repository.",
      ]
    : ["repo", "workflow", "read:org"]
        .filter(
          (scope) =>
            !scopes.includes(scope) &&
            !(scope === "read:org" && (scopes.includes("admin:org") || scopes.includes("write:org"))),
        )
        .map((scope) => `Token is missing ${scope}; operations requiring it may fail.`);
}
