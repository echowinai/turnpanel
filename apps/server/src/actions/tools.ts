import {
  ACTIONS,
  type ActionRunEvent,
  type AnyAction,
  ApiError,
  actionLink,
  actionSpace,
  actionTools,
  checkAction,
  type Principal,
} from "@turnpanel/api";
import { z } from "zod";
import type { Broker } from "../broker/broker.js";
import type { ToolRegistry } from "../registry/registry.js";
import type { Hub } from "../stream/hub.js";

export interface ActionToolsDeps {
  broker: Broker;
  hasDesktop(spaceId: string): boolean;
  hub: Hub;
  /** The address people reach TurnPanel at, for a full link; undefined when it isn't known. */
  publicUrl?: () => string | undefined;
}

/**
 * The person a caller acts for, as their own signed-in window would be: what the action needs is decided for
 * them, since it is their window that does it (actions.md section 3).
 */
function asPerson(p: Principal): Principal {
  return { caller: "session", personId: p.personId, spaces: "all", origin: p.origin };
}

/** Whether the person may use what an action leads to, in the space it works in. */
function allowed(
  deps: ActionToolsDeps,
  p: Principal,
  action: AnyAction,
  spaceId: string | undefined,
): boolean {
  if (action.id === "desktop.open" && spaceId && !deps.hasDesktop(spaceId)) return false;
  if (!action.needs) return true;
  if (action.needs.scope === "space" && !spaceId) return true;
  return deps.broker.decide(asPerson(p), action.needs, spaceId, {}).allowed;
}

/** `actions.list` and `actions.run` (actions.md section 4): the action registry for jobs, programs, apps and the CLI. */
export function registerActionTools(registry: ToolRegistry, deps: ActionToolsDeps): void {
  registry.implement(actionTools.actionsList, (input, ctx) => {
    const p = ctx.principal;
    const here = registry.impliedSpace(p);
    const words = (input.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const items = ACTIONS.filter((a) => a.remote)
      .filter((a) => allowed(deps, p, a, a.space ? here : undefined))
      .filter((a) => {
        const hay = `${a.id} ${a.label} ${a.description} ${a.keywords ?? ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .map((a) => ({
        id: a.id,
        label: a.label,
        description: a.description,
        icon: a.icon,
        kind: a.kind,
        space: a.space,
        params: z.toJSONSchema(a.params, { io: "input", unrepresentable: "any" }) as Record<string, unknown>,
      }));
    return { items };
  });

  registry.implement(actionTools.actionsRun, (input, ctx) => {
    const p = ctx.principal;
    const personId = p.personId as string;
    // A job or app drives only the window of the person it acts for, never anyone else's.
    if (input.personId !== undefined && input.personId !== personId)
      throw new ApiError("forbidden", "You can only do actions in the window of the person you act for.");
    const check = checkAction(input.id, input.params ?? {});
    if (!check.ok)
      throw new ApiError(
        check.reason.startsWith("There is no action") ? "not_found" : "invalid_input",
        `${check.reason} Call actions.list to see the ids and their params.`,
      );
    const { action, params } = check;
    if (!action.remote)
      throw new ApiError("forbidden", `${action.label} is the person's own to do; offer something else.`);
    const spaceId = actionSpace(action, params, registry.impliedSpace(p));
    const link = actionLink(action, params, spaceId);
    if (!link) throw new ApiError("invalid_input", `${action.label} works in a space: give params.spaceId.`);
    if (!allowed(deps, p, action, spaceId))
      throw new ApiError("forbidden", `The person you act for can't use ${action.label} here.`);

    const topic = `actions:${personId}` as const;
    const windows = deps.hub.subscriberCount(topic);
    if (windows > 0) {
      const event: ActionRunEvent = {
        type: "action.run",
        requestId: ctx.requestId,
        id: action.id,
        params: spaceId && action.space ? { ...params, spaceId } : params,
        from: {
          caller: p.caller as ActionRunEvent["from"]["caller"],
          ...(spaceId ? { spaceId } : {}),
          ...(p.jobId ? { jobId: p.jobId } : {}),
          ...(p.appId ? { appId: p.appId } : {}),
        },
      };
      deps.hub.publish(topic, event);
    }
    const base = deps.publicUrl?.();
    const url = base ? new URL(link, base).toString() : undefined;
    return {
      delivered: windows > 0,
      windows,
      link,
      ...(url ? { url } : {}),
      message:
        windows > 0
          ? `Sent ${action.label} to the person's open TurnPanel window.`
          : `The person has no TurnPanel window open. Show them the link instead: ${url ?? link}`,
    };
  });
}
