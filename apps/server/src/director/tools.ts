import {
  ApiError,
  type DirectorWorkItem,
  directorTools,
  harnessTools,
  jobTools,
  type Principal,
} from "@turnpanel/api";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import { overview } from "./overview.js";
import type { DirectorService } from "./service.js";
import { rankDirectorWork } from "./work.js";

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

/** The person's own Director tools (director.md section 10). The broker has already allowed the person. */
export function registerDirectorTools(
  registry: ToolRegistry,
  director: DirectorService,
  work: (personId: string, limit: number) => DirectorWorkItem[] = () => [],
  route?: (req: CallRequest) => Promise<unknown>,
  remoteNodes?: () => string[],
): void {
  registry.implement(directorTools.directorRoutingSet, ({ preferences }, ctx) => ({
    preferences: director.setAgentPreferences(personOf(ctx.principal), preferences),
  }));
  registry.implement(directorTools.directorRouting, async ({ spaceId }, ctx) => {
    const preferences = director.settings(personOf(ctx.principal))?.agentPreferences ?? [];
    const { items } = harnessTools.harnessesAccounts.output.parse(await ctx.call("harnesses.accounts", {}));
    const accounts = items.map(({ harness, label, accountScope, state, method, checkedAt }) => ({
      harness,
      label,
      accountScope,
      state,
      method,
      checkedAt,
    }));
    if (!spaceId || !preferences.length) return { preferences, accounts };
    const tool = jobTools.jobsSubAgentOptions.name;
    const options = jobTools.jobsSubAgentOptions.output.parse(
      await (route
        ? route({ tool, input: {}, space: spaceId, principal: ctx.principal })
        : ctx.call(tool, {}, spaceId)),
    );
    const availability = preferences.map(({ harness, model }) => {
      const option = options.harnesses.find((h) => h.harness === harness);
      if (!option) {
        const missing = options.notInstalled.find((entry) => entry.harness === harness);
        return missing?.next === "prepare" ? ("offer_install" as const) : ("unavailable" as const);
      }
      const account = accounts.find((a) => a.harness === harness);
      if (account?.accountScope === "space") return "verify_login" as const;
      if (account?.state === "signed_out") return "sign_in" as const;
      if (account && account.state !== "signed_in") return "verify_login" as const;
      return option.models.some((m) => m.id === model) ? ("listed" as const) : ("unlisted" as const);
    });
    return { preferences, accounts, availability };
  });
  registry.implement(directorTools.directorOverview, (input, ctx) =>
    overview(
      route
        ? {
            call: (tool, toolInput, space) =>
              route({
                tool,
                input: toolInput,
                ...(space ? { space } : {}),
                principal: ctx.principal,
              }),
          }
        : ctx,
      input.limit,
      input.spaceId,
    ),
  );
  registry.implement(directorTools.directorWork, async (input, ctx) => {
    const person = personOf(ctx.principal);
    const items = work(person, input.limit);
    const unavailableNodes: string[] = [];
    if (route && !input.nodeId)
      await Promise.all(
        (remoteNodes?.() ?? []).map(async (nodeId) => {
          try {
            const result = directorTools.directorWork.output.parse(
              await route({
                principal: ctx.principal,
                tool: directorTools.directorWork.name,
                input: { nodeId, limit: input.limit },
              }),
            );
            items.push(...result.items);
          } catch {
            unavailableNodes.push(nodeId);
          }
        }),
      );
    return {
      items: rankDirectorWork(items, input.limit),
      ...(unavailableNodes.length ? { unavailableNodes } : {}),
      delegateJobDecisions: director.settings(person)?.delegateJobDecisions === true,
    };
  });
  registry.implement(directorTools.directorGet, async (_input, ctx) => {
    const person = personOf(ctx.principal);
    // The month's spend is checked whenever it is shown too (director.md section 8).
    const spent = await director.checkBudget(person).catch(() => undefined);
    return director.status(person, spent);
  });
  registry.implement(directorTools.directorEnable, (_input, ctx) => director.enable(personOf(ctx.principal)));
  registry.implement(directorTools.directorPrepare, (_input, ctx) =>
    director.prepare(personOf(ctx.principal)),
  );
  registry.implement(directorTools.directorSetupRestart, (_input, ctx) =>
    director.restartSetup(personOf(ctx.principal)),
  );
  registry.implement(directorTools.directorDisable, (_input, ctx) =>
    director.disable(personOf(ctx.principal)),
  );
  registry.implement(directorTools.directorPause, (_input, ctx) => director.pause(personOf(ctx.principal)));
  registry.implement(directorTools.directorResume, (_input, ctx) => director.resume(personOf(ctx.principal)));
  registry.implement(directorTools.directorReset, (_input, ctx) => director.reset(personOf(ctx.principal)));
  registry.implement(directorTools.directorSettingsSet, (input, ctx) => {
    if (input.delegateJobDecisions !== undefined && ctx.principal.caller !== "session")
      throw new ApiError("forbidden", "Only the signed-in member can change job decision delegation.");
    return director.setSettings(personOf(ctx.principal), input);
  });
  registry.implement(directorTools.directorConfirm, (input, ctx) => {
    // Only the person decides, never their Director (director.md section 4.1); the tool's rule says so too.
    if (ctx.principal.caller !== "session")
      throw new ApiError("forbidden", "Only you can allow or deny what your Director asks, in TurnPanel.");
    return director.confirm(personOf(ctx.principal), input);
  });
}
