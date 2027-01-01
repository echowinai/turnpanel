import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

export const INBOX_TASK_KINDS = ["decision", "feedback", "input", "review", "task"] as const;
export const inboxTaskKind = z.enum(INBOX_TASK_KINDS);
export type InboxTaskKind = z.infer<typeof inboxTaskKind>;

export const INBOX_TASK_STATUSES = ["needs_action", "backlog", "in_progress", "done"] as const;
export const inboxTaskStatus = z.enum(INBOX_TASK_STATUSES);
export type InboxTaskStatus = z.infer<typeof inboxTaskStatus>;

export const INBOX_TASK_PRIORITIES = ["urgent", "normal", "low"] as const;
export const inboxTaskPriority = z.enum(INBOX_TASK_PRIORITIES);
export type InboxTaskPriority = z.infer<typeof inboxTaskPriority>;

export const INBOX_TASK_CREATORS = ["director", "person", "job"] as const;
export const inboxTaskCreator = z.enum(INBOX_TASK_CREATORS);
export type InboxTaskCreator = z.infer<typeof inboxTaskCreator>;

export const inboxTask = z.object({
  id: z.string(),
  personId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  kind: inboxTaskKind,
  status: inboxTaskStatus,
  priority: inboxTaskPriority,
  createdBy: inboxTaskCreator,
  spaceId: z.string().nullable(),
  jobId: z.string().nullable(),
  outcomeId: z.string().nullable(),
  linkRoute: z.string().nullable(),
  response: z.string().nullable(),
  dueAt: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type InboxTask = z.infer<typeof inboxTask>;

export const inboxTasksList = defineTool({
  name: "inbox.tasks.list",
  annotations: { readOnlyHint: true },
  description:
    "List items on the person's Inbox Kanban backlog (decisions, feedback, input, reviews and tasks collected by Director, jobs or the person).",
  input: z.object({
    taskId: z.string().min(1).optional(),
    status: inboxTaskStatus.optional(),
    spaceId: z.string().min(1).optional(),
    includeDone: z.boolean().default(true),
    limit: z.number().int().min(1).max(200).default(100),
  }),
  output: z.object({ items: z.array(inboxTask) }),
  access: "self",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
  director: "allow",
});

export const inboxTasksCreate = defineTool({
  name: "inbox.tasks.create",
  annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    "Add a task to the person's Inbox Kanban backlog when their input, decision, feedback or review is needed. Link spaceId, jobId, outcomeId or linkRoute so they can jump straight to context. When the person answers or resolves a Director-created item, TurnPanel wakes Director with their response.",
  input: z.object({
    title: z.string().trim().min(1).max(160),
    description: z.string().trim().max(2000).nullable().optional(),
    kind: inboxTaskKind.default("task"),
    status: inboxTaskStatus.optional(),
    priority: inboxTaskPriority.default("normal"),
    spaceId: z.string().min(1).nullable().optional(),
    jobId: z.string().min(1).nullable().optional(),
    outcomeId: z.string().min(1).nullable().optional(),
    linkRoute: z.string().trim().max(300).nullable().optional(),
    dueAt: z.string().datetime().nullable().optional(),
  }),
  output: z.object({ task: inboxTask }),
  access: "self",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
  director: "allow",
  auditInput: ["title", "kind", "status", "priority", "spaceId"],
});

export const inboxTasksUpdate = defineTool({
  name: "inbox.tasks.update",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Update an Inbox Kanban backlog item's status, priority, details or response. Submitting a response or moving a Director-created item to done wakes Director with the person's input.",
  input: z.object({
    taskId: z.string().min(1),
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    kind: inboxTaskKind.optional(),
    status: inboxTaskStatus.optional(),
    priority: inboxTaskPriority.optional(),
    spaceId: z.string().min(1).nullable().optional(),
    jobId: z.string().min(1).nullable().optional(),
    outcomeId: z.string().min(1).nullable().optional(),
    linkRoute: z.string().trim().max(300).nullable().optional(),
    response: z.string().trim().max(4000).nullable().optional(),
    dueAt: z.string().datetime().nullable().optional(),
  }),
  output: z.object({ task: inboxTask }),
  access: "self",
  exposure: exposedTo("session", "key", "job", "run"),
  scope: "workspace",
  director: "allow",
  auditInput: ["taskId", "status", "kind", "priority"],
});

export const inboxTasksDelete = defineTool({
  name: "inbox.tasks.delete",
  annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: false },
  description: "Remove an item from the person's Inbox Kanban backlog.",
  input: z.object({ taskId: z.string().min(1) }),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
  auditInput: ["taskId"],
});

export const inboxTasksPending = defineTool({
  name: "inbox.tasks.pending",
  description: "Page through personal Inbox items needing action, without task contents.",
  annotations: { readOnlyHint: true },
  input: z.object({ cursor: z.string().min(1).optional() }),
  output: z.object({
    items: z.array(inboxTask.pick({ id: true, kind: true, spaceId: true })),
    next: z.string().nullable(),
  }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
});
