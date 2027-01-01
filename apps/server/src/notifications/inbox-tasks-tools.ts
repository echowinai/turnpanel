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

  registry.implement(inboxTaskTools.inboxTasksPending, (input, ctx) => {
    const me = personOf(ctx.principal);
    // Only return a cursor the person can see, even if whole pages have lost access.
    const access = new Map<string, boolean>();
    const items: Pick<InboxTask, "id" | "kind" | "spaceId">[] = [];
    let cursor = input.cursor;
    for (;;) {
      const rows = store.pending(me, cursor);
      for (const row of rows) {
        const { spaceId } = row;
        if (spaceId) {
          if (!access.has(spaceId)) access.set(spaceId, deps.canAccessSpace(me, spaceId));
          if (!access.get(spaceId)) continue;
        }
        if (items.length === 200) return { items, next: items.at(-1)?.id ?? null };
        items.push(row);
      }
      if (rows.length < 201) return { items, next: null };
      cursor = rows.at(-1)?.id;
    }
  });

  registry.implement(inboxTaskTools.inboxTasksList, (input, ctx) => {
    const me = personOf(ctx.principal);
    if (input.spaceId && !deps.canAccessSpace(me, input.spaceId)) {
      throw new ApiError("not_found", "That space doesn't exist, or you can't reach it.");
    }
    const items = store
      .list(me, {
        taskId: input.taskId,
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
