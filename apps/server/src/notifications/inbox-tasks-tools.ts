import {
  ApiError,
  type InboxTask,
  type InboxTaskCreator,
  inboxTaskTools,
  type Principal,
} from "@turnpanel/api";
import type { ToolRegistry } from "../registry/registry.js";
import type { InboxTaskStore } from "./inbox-tasks.js";

function personOf(p: Principal): string {
  if (!p.personId) throw new ApiError("unauthenticated", "Sign in first.");
  return p.personId;
}

function creatorOf(p: Principal): InboxTaskCreator {
  if (p.caller === "director") return "director";
  if (p.caller === "job" || p.caller === "run") return "job";
  return "person";
}

export interface InboxTaskToolsDeps {
  store: InboxTaskStore;
  canAccessSpace(personId: string, spaceId: string): boolean;
  /** Publishes `inbox.tasks.changed` on `workspace:notifications` for the person. */
  changed(personId: string): void;
  /** Wakes the person's Director when the person answers or resolves a Director-created task. */
  onDirectorTaskResolved?(personId: string, task: InboxTask): void;
}

export function registerInboxTaskTools(registry: ToolRegistry, deps: InboxTaskToolsDeps): void {
  const { store } = deps;

  registry.implement(inboxTaskTools.inboxTasksList, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (input.spaceId && !deps.canAccessSpace(me, input.spaceId)) {
      throw new ApiError("not_found", "That space doesn't exist, or you can't reach it.");
    }
    const items = store
      .list(me, {
        status: input.status,
        spaceId: input.spaceId,
        includeDone: input.includeDone,
        limit: input.limit,
      })
      .filter((t) => !t.spaceId || deps.canAccessSpace(me, t.spaceId));
    return { items };
  });

  registry.implement(inboxTaskTools.inboxTasksCreate, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (input.spaceId && !deps.canAccessSpace(me, input.spaceId)) {
      throw new ApiError("not_found", "That space doesn't exist, or you can't reach it.");
    }
    const task = store.create(me, {
      ...input,
      createdBy: creatorOf(ctx.principal),
    });
    ctx.audit({
      action: "inbox_task.created",
      outcome: "success",
      target: { type: "person", id: me },
      details: {
        taskId: task.id,
        kind: task.kind,
        status: task.status,
        priority: task.priority,
        spaceId: task.spaceId,
        createdBy: task.createdBy,
      },
    });
    deps.changed(me);
    return { task };
  });

  registry.implement(inboxTaskTools.inboxTasksUpdate, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (input.spaceId && !deps.canAccessSpace(me, input.spaceId)) {
      throw new ApiError("not_found", "That space doesn't exist, or you can't reach it.");
    }
    const { taskId, ...patch } = input;
    const { previous, task } = store.update(me, taskId, patch);
    ctx.audit({
      action: "inbox_task.updated",
      outcome: "success",
      target: { type: "person", id: me },
      details: {
        taskId: task.id,
        status: task.status,
        kind: task.kind,
        priority: task.priority,
      },
    });
    deps.changed(me);
    const newlyResolved = previous.status !== "done" && task.status === "done";
    const newlyAnswered =
      typeof patch.response === "string" &&
      patch.response.trim().length > 0 &&
      patch.response.trim() !== (previous.response ?? "").trim();
    if (
      ctx.principal.caller === "session" &&
      task.createdBy === "director" &&
      (newlyResolved || newlyAnswered)
    ) {
      deps.onDirectorTaskResolved?.(me, task);
    }
    return { task };
  });

  registry.implement(inboxTaskTools.inboxTasksDelete, (input, ctx) => {
    const me = personOf(ctx.principal);
    store.delete(me, input.taskId);
    ctx.audit({
      action: "inbox_task.deleted",
      outcome: "success",
      target: { type: "person", id: me },
      details: { taskId: input.taskId },
    });
    deps.changed(me);
    return { ok: true as const };
  });
}
