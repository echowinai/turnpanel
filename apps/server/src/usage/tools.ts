import { ApiError, type UsageResult, usageTools } from "@turnpanel/api";
import type { Broker } from "../broker/broker.js";
import type { CallRequest, ToolRegistry } from "../registry/registry.js";
import type { SpaceStore } from "../spaces/space-store.js";
import type { Database } from "../storage/database.js";
import type { UsagePrices } from "./prices.js";
import { mergeUsage, queryUsage } from "./query.js";

export function registerUsageTools(
  registry: ToolRegistry,
  deps: {
    broker: Broker;
    store: SpaceStore;
    db(space: string): Database;
    prices: UsagePrices;
    name?(dimension: string, key: string, space: string): string;
    call(request: CallRequest): Promise<unknown>;
  },
) {
  registry.implement(usageTools.setPrice, (input) => {
    deps.prices.add(input);
    return { saved: true as const };
  });
  registry.implement(usageTools.spaceQuery, (input, ctx) => {
    const scope = deps.broker.usageVisibility(ctx.principal, ctx.spaceId);
    const result = queryUsage(deps.db(ctx.spaceId as string), input, scope.person);
    for (const row of result.breakdown)
      row.name = deps.name?.(input.groupBy, row.key, ctx.spaceId as string) ?? row.name;
    for (const row of result.details)
      row.name = deps.name?.(input.secondDimension ?? "model", row.key, ctx.spaceId as string) ?? row.name;
    for (const row of result.harnesses)
      row.name = deps.name?.("harness", row.key, ctx.spaceId as string) ?? row.name;
    return result;
  });
  registry.implement(usageTools.query, async (input, ctx) => {
    const scope = deps.broker.usageVisibility(ctx.principal);
    const spaces = deps.store
      .all({ includeArchived: true })
      .filter(
        (s) =>
          (!input.filters.space || input.filters.space === s.id) &&
          (ctx.principal.spaces === "all" || ctx.principal.spaces.includes(s.id)) &&
          deps.broker.effectiveSpaceRole(ctx.principal.personId as string, s.id),
      );
    const results: UsageResult[] = [];
    const unavailable: string[] = [];
    // Small fanout batches keep a large organization from opening every space at once.
    for (let i = 0; i < spaces.length; i += 8)
      await Promise.all(
        spaces.slice(i, i + 8).map(async (s) => {
          try {
            const filters = {
              ...input.filters,
              ...(scope.person ? { user: input.filters.user ?? scope.person } : {}),
            };
            results.push(
              (await deps.call({
                principal: ctx.principal,
                tool: usageTools.spaceQuery.name,
                space: s.id,
                input: { ...input, filters },
              })) as UsageResult,
            );
          } catch (error) {
            if (error instanceof ApiError && (error.code === "forbidden" || error.code === "not_found"))
              return;
            unavailable.push(s.id);
          }
        }),
      );
    return mergeUsage(results, input, unavailable);
  });
}
