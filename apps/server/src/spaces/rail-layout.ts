import { ApiError, railTools as t } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { Database } from "../storage/database.js";

export interface RailLayoutDeps {
  cluster: Database;
  /** True when the person can reach the space; ids they can't reach are dropped so a layout never leaks one. */
  canAccess(personId: string, spaceId: string): boolean;
}

const parse = (text: string | undefined): string[] => {
  try {
    const v: unknown = JSON.parse(text ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const unique = (ids: string[]) => [...new Set(ids)];

/** `rail.layout.get` and `.set` over the `rail_layouts` row of the signed-in person (screens.md section 1). */
export function registerRailLayoutTools(registry: ToolRegistry, deps: RailLayoutDeps): void {
  const view = (personId: string) => {
    const row = deps.cluster.get<{ order: string; more: string }>(
      `select "order", more from rail_layouts where user_id = ?`,
      [personId],
    );
    return {
      order: unique(parse(row?.order)).filter((id) => deps.canAccess(personId, id)),
      more: unique(parse(row?.more)).filter((id) => deps.canAccess(personId, id)),
    };
  };

  registry.implement(t.railLayoutGet, (_input, ctx) => {
    if (!ctx.principal.personId) throw new ApiError("unauthenticated", "Sign in first.");
    return view(ctx.principal.personId);
  });

  registry.implement(t.railLayoutSet, (input, ctx) => {
    const me = ctx.principal.personId;
    if (!me) throw new ApiError("unauthenticated", "Sign in first.");
    const order = unique(input.order).filter((id) => deps.canAccess(me, id));
    const more = unique(input.more).filter((id) => deps.canAccess(me, id));
    deps.cluster.run(
      `insert into rail_layouts (user_id, "order", more) values (?, ?, ?)
       on conflict (user_id) do update set "order" = excluded."order", more = excluded.more`,
      [me, JSON.stringify(order), JSON.stringify(more)],
    );
    return view(me);
  });
}
