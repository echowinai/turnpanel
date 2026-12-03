import { ApiError, accountsTools } from "@turnpanel/api";
import type { CallContext, ToolRegistry } from "../registry/registry.js";
import type { SavedAccounts } from "./store.js";

/**
 * The `accounts.*` tools (harnesses.md §6, "Several accounts"): a person's own accounts with a harness or GitHub.
 * Only ever the caller's: an organization admin removes someone's sign-in with `harnesses.logout` or
 * `github.signOut`, which forget every account with it.
 */
export function registerSavedAccountTools(registry: ToolRegistry, accounts: SavedAccounts): void {
  const personOf = (ctx: CallContext): string => {
    const id = ctx.principal.personId;
    if (!id) throw new ApiError("unauthenticated", "Sign in first.");
    return id;
  };
  const output = (personId: string, service: string): accountsTools.AccountsOutput => {
    const { rotation, allowPaidUsage, items } = accounts.list(personId, service);
    return { service, label: accounts.port(service).label, rotation, allowPaidUsage, items };
  };
  const target = (service: string, accountId?: string) => ({
    type: "saved_account",
    id: accountId ?? service,
    name: service,
  });

  registry.implement(accountsTools.accountsList, (input, ctx) => output(personOf(ctx), input.service));

  registry.implement(accountsTools.accountsSwitch, async (input, ctx) => {
    const personId = personOf(ctx);
    await accounts.switchTo(personId, input.service, input.accountId);
    ctx.audit({
      action: "account.switched",
      outcome: "success",
      target: target(input.service, input.accountId),
      details: { service: input.service, automatic: false },
    });
    return output(personId, input.service);
  });

  registry.implement(accountsTools.accountsUpdate, (input, ctx) => {
    const personId = personOf(ctx);
    accounts.update(personId, input.service, input.accountId, {
      name: input.name,
      rotation: input.rotation,
      position: input.position,
    });
    return output(personId, input.service);
  });

  registry.implement(accountsTools.accountsRemove, async (input, ctx) => {
    const personId = personOf(ctx);
    await accounts.remove(personId, input.service, input.accountId);
    ctx.audit({
      action: "account.removed",
      outcome: "success",
      target: target(input.service, input.accountId),
      details: { service: input.service },
    });
    return output(personId, input.service);
  });

  registry.implement(accountsTools.accountsSetRotation, (input, ctx) => {
    const personId = personOf(ctx);
    accounts.setRotation(personId, input.service, input.enabled, input.allowPaidUsage);
    ctx.audit({
      action: "account.rotation_changed",
      outcome: "success",
      target: target(input.service),
      details: {
        service: input.service,
        enabled: input.enabled,
        ...(input.allowPaidUsage !== undefined ? { allowPaidUsage: input.allowPaidUsage } : {}),
      },
    });
    return output(personId, input.service);
  });
}
