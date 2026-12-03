import { ApiError, accountTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { AccountConnection } from "./account-connection.js";

export interface AccountToolsDeps {
  account: AccountConnection;
  /** Why disconnecting would lock everyone out (only Sign in with TurnPanel), or undefined (identity.md section 3). */
  disconnectRefusal?(): string | undefined;
}

function by(principal: { personId?: string | undefined }): string {
  return principal.personId ?? "unknown";
}

/** account.get, account.connect and account.disconnect (config-and-air-gap.md §4). The broker has already checked the role. */
export function registerAccountTools(registry: ToolRegistry, deps: AccountToolsDeps): void {
  const { account } = deps;

  registry.implement(accountTools.accountGet, async (input) =>
    input.refresh ? account.refresh() : account.info,
  );

  registry.implement(accountTools.accountConnect, async (input, ctx) => {
    const result =
      input.action === "start"
        ? await account.startConnect(by(ctx.principal))
        : await account.pollConnect(input.attemptId, by(ctx.principal));
    if (result.status === "connected") {
      ctx.audit({
        action: "account_connection.changed",
        outcome: "success",
        target: { type: "account", name: result.account.email ?? "account" },
        details: { change: "connected", plan: result.account.plan },
      });
    }
    return result;
  });

  registry.implement(accountTools.accountDisconnect, async (_input, ctx) => {
    const refused = deps.disconnectRefusal?.();
    if (refused) throw new ApiError("conflict", refused);
    const email = account.info.email;
    await account.disconnect();
    ctx.audit({
      action: "account_connection.changed",
      outcome: "success",
      target: { type: "account", name: email ?? "account" },
      details: { change: "disconnected" },
    });
    return { ok: true as const };
  });
}
