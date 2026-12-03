import { ApiError, moveTools as t } from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { MoveSource } from "./source.js";

/**
 * The `move.*` tools (migration.md section 9), on the source. Organization admins read; only the organization owner
 * changes anything (section 2), checked here as transferring ownership is.
 */
export function registerMoveTools(
  registry: ToolRegistry,
  source: MoveSource,
  isOwner: (personId: string | null | undefined) => boolean,
): void {
  const owner = (personId: string | null | undefined): string => {
    if (!personId || !isOwner(personId)) {
      throw new ApiError("forbidden", "Only the organization's owner can move it to another machine.");
    }
    return personId;
  };

  registry.implement(t.movePlan, (input) => source.plan(input));

  registry.implement(t.moveStart, async (input, ctx) =>
    source.start(
      {
        transport: input.transport,
        ...(input.targetId ? { targetId: input.targetId } : {}),
        undoHours: input.undoHours,
      },
      owner(ctx.principal.personId),
    ),
  );

  registry.implement(t.moveCode, (input, ctx) =>
    source.rotateCode(input.moveId, owner(ctx.principal.personId)),
  );

  registry.implement(t.moveConfirm, (input, ctx) => ({
    move: source.confirm(input.moveId, input.checkPhrase, owner(ctx.principal.personId)),
  }));

  registry.implement(t.moveGet, (input) => ({ move: source.get(input.moveId) }));

  registry.implement(t.moveList, () => ({ moves: source.list() }));

  registry.implement(t.moveSwitch, (input, ctx) => ({
    move: source.switch(input.moveId, input.at, owner(ctx.principal.personId)),
  }));

  registry.implement(t.moveCancel, async (input, ctx) => ({
    move: await source.cancel(input.moveId, owner(ctx.principal.personId)),
  }));

  registry.implement(t.moveUndo, async (input, ctx) => ({
    move: await source.undo(input.moveId, input.targetOff, owner(ctx.principal.personId)),
  }));

  registry.implement(t.moveFinish, async (input, ctx) => ({
    move: await source.finish(input.moveId, owner(ctx.principal.personId)),
  }));

  registry.implement(t.moveCleanup, (input, ctx) =>
    source.cleanup(input.moveId, input.confirmName, owner(ctx.principal.personId)),
  );
}
