import { useQuery } from "@tanstack/react-query";
import type { AccessClass, Space, SpaceRole } from "@turnpanel/api";
import { useCallback } from "react";
import { isAdminRole, type Me, useSession } from "../auth/session";
import { useApi } from "./hooks";
import { type ToolName, uiTools } from "./tools";

/** The names of the tools the server lists for this person (`GET /api/v1/tools`, api.md §5). */
export function useVisibleTools(): Set<string> | null {
  const api = useApi();
  const query = useQuery<Set<string>>({
    queryKey: ["tools", "visible"],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const body = await api.getJson<{ items: { name: string }[] }>("/api/v1/tools", signal);
      return new Set(body.items.map((t) => t.name));
    },
  });
  // Until the list arrives (or when it can't be read) nothing is hidden: the broker still decides every call.
  return query.data ?? null;
}

/** A workspace admin administers every space (the broker's `effectiveSpaceRole`). */
export function effectiveSpaceRole(me: Pick<Me, "role">, space: Pick<Space, "role"> | undefined): SpaceRole {
  return isAdminRole(me.role) ? "admin" : (space?.role ?? "viewer");
}

const SPACE_ALLOWS: Record<SpaceRole, ReadonlySet<AccessClass>> = {
  viewer: new Set(["read"]),
  member: new Set(["read", "act", "manage"]),
  admin: new Set(["read", "act", "manage", "space_admin"]),
};

/**
 * Whether the person's role could pass the broker for a tool, as a hint for showing a control. The server decides
 * every call; this only keeps controls the person can't use out of their way.
 */
export function roleAllows(access: AccessClass, me: Pick<Me, "role">, space?: Pick<Space, "role">): boolean {
  switch (access) {
    case "self":
      return true;
    case "workspace_admin":
      return isAdminRole(me.role);
    case "auditor":
      return isAdminRole(me.role) || me.role === "auditor";
    default:
      return SPACE_ALLOWS[effectiveSpaceRole(me, space)].has(access);
  }
}

/**
 * Decides whether a control for a tool shows. A tool the server doesn't list for this person hides its
 * controls; a role that can't pass the tool's access class does too. `owner` picks the class for tools
 * whose access depends on whose value it is (a personal secret is the person's own).
 */
export function canUse(
  name: ToolName,
  ctx: {
    me: Pick<Me, "role">;
    space?: Pick<Space, "role">;
    visible: Set<string> | null;
    owner?: "space" | "person";
    input?: Record<string, unknown>;
  },
): boolean {
  if (ctx.visible && !ctx.visible.has(name)) return false;
  const tool = uiTools[name];
  const access: AccessClass =
    (ctx.owner || ctx.input) && "accessFor" in tool && tool.accessFor
      ? (tool.accessFor as (input: Record<string, unknown>) => AccessClass)(ctx.input ?? { owner: ctx.owner })
      : tool.access;
  return roleAllows(access, ctx.me, ctx.space);
}

/** `const can = useCan(space)`, then `can("memory.forget")`. Memoised so callers can depend on it safely. */
export function useCan(space?: Pick<Space, "role">) {
  const visible = useVisibleTools();
  const meRole = useSession().data?.role;
  const spaceRole = space?.role;
  return useCallback(
    (name: ToolName, input?: "space" | "person" | Record<string, unknown>) =>
      meRole
        ? canUse(name, {
            me: { role: meRole },
            space: spaceRole ? { role: spaceRole } : undefined,
            visible,
            ...(typeof input === "string" ? { owner: input } : input ? { input } : {}),
          })
        : false,
    [meRole, spaceRole, visible],
  );
}
