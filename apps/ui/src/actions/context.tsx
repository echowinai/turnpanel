import { type AnyAction, actionSpace, checkAction, type Space } from "@turnpanel/api";
import { createContext, useCallback, useContext, useMemo } from "react";
import { roleAllows } from "../api/capabilities";
import type { Me } from "../auth/session";
import { type ActionEnv, runHandler } from "./handlers";

/** Who asks: the person themselves (the palette, a link), or an agent's button or a delivered `actions.run`. */
export type ActionSource = "person" | "agent";

export type ActionVerdict =
  | { ok: true; action: AnyAction; params: Record<string, string> }
  | { ok: false; reason: string; action?: AnyAction };

export interface ActionsApi {
  /** Whether this window can do the action now, and why not in words for a tooltip. */
  check(id: string, params?: unknown, source?: ActionSource): ActionVerdict;
  /** Does it when it can; answers the verdict either way. */
  run(id: string, params?: unknown, source?: ActionSource): ActionVerdict;
}

const ActionsContext = createContext<ActionsApi | null>(null);
export const ActionsProvider = ActionsContext.Provider;

/** The frame's action runner (actions.md section 2); null outside the signed-in frame. */
export const useActions = (): ActionsApi | null => useContext(ActionsContext);

/** What the window itself must offer for a window-only action to work. */
function windowHas(action: AnyAction, env: ActionEnv): boolean {
  switch (action.id) {
    case "director.voice":
      return !!env.directorVoice;
    case "panel.toggle":
      return Boolean(env.toggleLeft);
    case "terminal.toggle":
      return Boolean(env.toggleTerminal);
    case "session.signOut":
      return Boolean(env.signOut);
    default:
      return true;
  }
}

/**
 * Whether a person may use what an action leads to, as a hint like any control's (capabilities.ts): the tools the
 * server lists for them and their role. The server still decides every call the page then makes.
 */
export function mayUse(
  action: AnyAction,
  ctx: { me: Pick<Me, "role">; space?: Pick<Space, "role" | "kind">; visible: Set<string> | null },
): boolean {
  if (action.id === "desktop.open" && ctx.space?.kind !== "regular") return false;
  if (
    (action.id === "director.open" || action.id === "director.voice") &&
    ctx.me.role !== "admin" &&
    ctx.me.role !== "owner"
  )
    return false;
  const tool = action.needs;
  if (!tool) return true;
  if (ctx.visible && !ctx.visible.has(tool.name)) return false;
  return roleAllows(tool.access, ctx.me, tool.scope === "space" ? ctx.space : undefined);
}

export function useActionsApi(o: {
  env: ActionEnv;
  me: Me;
  spaces: Space[];
  visible: Set<string> | null;
  onRun?: (action: AnyAction, params: Record<string, string>, spaceId?: string) => void;
}): ActionsApi {
  const { env, me, spaces, visible, onRun } = o;
  const check = useCallback(
    (id: string, params: unknown = {}, source: ActionSource = "person"): ActionVerdict => {
      const checked = checkAction(id, params);
      if (!checked.ok) return checked;
      const { action } = checked;
      if (source === "agent" && !action.remote)
        return { ok: false, action, reason: `Only you can do ${action.label}, from the command palette.` };
      const spaceId = actionSpace(action, checked.params, env.spaceId);
      const space = spaceId ? spaces.find((s) => s.id === spaceId) : undefined;
      if (action.space && !spaceId) return { ok: false, action, reason: "Open a space first." };
      if (action.space && !space) return { ok: false, action, reason: "That space isn't one you can reach." };
      if (!windowHas(action, env) || !mayUse(action, { me, space, visible }))
        return { ok: false, action, reason: `You can't use ${action.label} here.` };
      return checked;
    },
    [env, me, spaces, visible],
  );
  return useMemo<ActionsApi>(
    () => ({
      check,
      run(id, params, source) {
        const verdict = check(id, params, source);
        if (verdict.ok) {
          const { action, params: p } = verdict;
          const spaceId = actionSpace(action, p, env.spaceId);
          onRun?.(action, p, spaceId);
          runHandler(action, p, { ...env, spaceId });
        }
        return verdict;
      },
    }),
    [check, env, onRun],
  );
}
