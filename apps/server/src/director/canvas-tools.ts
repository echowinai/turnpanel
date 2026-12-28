import {
  ApiError,
  type AuditAction,
  CANVAS_LIVE_BINDING_REFERENCE,
  type CanvasLiveBindings,
  canvasTools,
  type DirectorCanvas,
  type Principal,
} from "@turnpanel/api";
import type { SurfaceOutcome } from "@turnpanel/ui-schema";
import type { ToolRegistry } from "../registry/registry.js";
import type { CanvasStore } from "./canvas.js";

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

export interface CanvasToolsDeps {
  /** Opens the CanvasStore for a person's Director space (or null when Director isn't set up yet). */
  store(personId: string): CanvasStore | null;
  /** Computes live `$live.*` bindings for the person's Director workspace. */
  live(personId: string, principal: Principal): Promise<CanvasLiveBindings>;
  /** Notifies SSE clients watching `director:<personId>` that Canvas changed. */
  changed(personId: string): void;
  /** Wakes Director when its person interacts with a Canvas control. */
  interacted(
    personId: string,
    event: {
      canvas: DirectorCanvas;
      action: string;
      summary: string;
      outcome: SurfaceOutcome;
      stateUpdated: boolean;
    },
  ): void;
  audit?(personId: string, action: AuditAction, details?: Record<string, unknown>): void;
}

function requireStore(deps: CanvasToolsDeps, personId: string): CanvasStore {
  const store = deps.store(personId);
  if (!store) {
    throw new ApiError("unavailable", "Director is not set up yet. Turn on Director first.");
  }
  return store;
}

/** Registers `canvas.get`, `canvas.set`, `canvas.patch`, `canvas.clear` and `canvas.interact`. */
export function registerCanvasTools(registry: ToolRegistry, deps: CanvasToolsDeps): void {
  registry.implement(canvasTools.canvasGet, async (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = deps.store(personId);
    const canvas = store ? store.get() : null;
    const live = input.includeLive ? await deps.live(personId, ctx.principal) : undefined;
    return {
      canvas,
      ...(live ? { live } : {}),
      ...(input.includeBindings ? { bindings: CANVAS_LIVE_BINDING_REFERENCE } : {}),
    };
  });

  registry.implement(canvasTools.canvasSet, async (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(deps, personId);
    const live = await deps.live(personId, ctx.principal);
    const { canvas, units } = store.set(
      {
        title: input.title,
        subtitle: input.subtitle,
        icon: input.icon,
        surface: input.surface,
        focus: input.focus,
      },
      live,
    );
    deps.audit?.(personId, "canvas.updated", {
      title: canvas.title,
      revision: canvas.revision,
      focus: canvas.focus,
      units,
    });
    deps.changed(personId);
    return {
      revision: canvas.revision,
      updatedAt: canvas.updatedAt,
      units,
      focused: canvas.focus,
    };
  });

  registry.implement(canvasTools.canvasPatch, async (input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(deps, personId);
    const live = await deps.live(personId, ctx.principal);
    const { canvas, units } = store.patch(
      {
        title: input.title,
        subtitle: input.subtitle,
        icon: input.icon,
        patch: input.patch,
        focus: input.focus,
      },
      live,
    );
    deps.audit?.(personId, "canvas.updated", {
      title: canvas.title,
      revision: canvas.revision,
      focus: canvas.focus,
      units,
      patched: true,
    });
    deps.changed(personId);
    return {
      revision: canvas.revision,
      updatedAt: canvas.updatedAt,
      units,
    };
  });

  registry.implement(canvasTools.canvasClear, (_input, ctx) => {
    const personId = personOf(ctx.principal);
    const store = requireStore(deps, personId);
    store.clear();
    deps.audit?.(personId, "canvas.cleared", {});
    deps.changed(personId);
    return { cleared: true as const };
  });

  registry.implement(canvasTools.canvasInteract, async (input, ctx) => {
    if (ctx.principal.caller !== "session") {
      throw new ApiError("forbidden", "Only the person can interact with the Director Canvas.");
    }
    const personId = personOf(ctx.principal);
    const store = requireStore(deps, personId);
    const live = await deps.live(personId, ctx.principal);
    const result = store.interact(input.outcome, live);
    deps.audit?.(personId, "canvas.interacted", {
      title: result.canvas.title,
      action: result.action,
      stateUpdated: result.stateUpdated,
      revision: result.canvas.revision,
    });
    deps.changed(personId);
    deps.interacted(personId, result);
    return {
      ok: true as const,
      summary: result.summary,
      revision: result.canvas.revision,
      stateUpdated: result.stateUpdated,
    };
  });
}
