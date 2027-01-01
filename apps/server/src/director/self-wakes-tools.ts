import { wakeTools } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { SelfWakes } from "./self-wakes.js";

/** `wakes.*` (director.md section 10). The registry has already applied the broker and the Director rule. */
export function registerSelfWakeTools(registry: ToolRegistry, wakes: SelfWakes): void {
  registry.implement(wakeTools.wakesCreate, (input, ctx) => {
    const result = wakes.create(ctx.principal, input);
    const { wake } = result;
    if (!result.existing)
      ctx.audit({
        action: "director.wake_created",
        outcome: "success",
        target: { type: "person", id: ctx.principal.personId as string },
        // Its reason is private to the conversation, so the log names only the trigger.
        details: { wakeId: wake.id, trigger: wake.trigger.type, dueAt: wake.dueAt },
      });
    return result;
  });
  registry.implement(wakeTools.wakesList, ({ includeEnded }, ctx) =>
    wakes.list(ctx.principal.personId, includeEnded),
  );
  registry.implement(wakeTools.wakesCancel, ({ wakeId }, ctx) => {
    const wake = wakes.cancel(ctx.principal.personId, wakeId);
    ctx.audit({
      action: "director.wake_cancelled",
      outcome: "success",
      target: { type: "person", id: ctx.principal.personId as string },
      details: { wakeId: wake.id, trigger: wake.trigger.type },
    });
    return { wake };
  });
}
