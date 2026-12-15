import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Director Canvas (director.md §10, §11; surfaces.md §1): Director's persistent, live generative UI app
 * docked in the right sidebar. Renders with `@turnpanel/ui-schema`, binds directly to live TurnPanel state
 * under `$live.*`, stores Director's own mutable `surface.data`, and accepts repeatable user interactions
 * through `canvas.interact`.
 */

const surfaceDocument = z
  .record(z.string(), z.unknown())
  .describe(
    '{ version: 1, layout?: "single" | "tiled", icon?: string, root: Unit, data?: {} }. Use $live.* paths to bind directly to live TurnPanel state (work, systems, outcomes, inbox, plan, director, now) and custom keys in data for Director-owned state. Call ui.describe for unit schemas and examples.',
  );

const canvasTone = z.enum(["neutral", "info", "success", "warning", "danger", "accent"]);

const liveListItem = z.object({
  title: z.string(),
  detail: z.string().optional(),
  icon: z.string().optional(),
  badge: z.string().optional(),
});

const liveBoardItem = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["todo", "in_progress", "done"]),
  priority: z.enum(["Low", "Medium", "High"]),
});

const liveChartItem = z.object({
  id: z.string(),
  label: z.string(),
  value: z.number(),
  detail: z.string().optional(),
});

const liveCell = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const liveRow = z.record(z.string(), liveCell);

export const canvasLiveBindings = z.object({
  director: z.object({
    name: z.string(),
    state: z.string(),
    stateLabel: z.string(),
    stateTone: canvasTone,
    harness: z.string(),
    model: z.string(),
    attention: z.number().int().nonnegative(),
    budgetSpentUsd: z.number(),
    budgetCapUsd: z.number().nullable(),
    budgetLabel: z.string(),
    budgetRatio: z.number().min(0).max(1),
    monthTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
  }),
  work: z.object({
    total: z.number().int().nonnegative(),
    activeCount: z.number().int().nonnegative(),
    runningCount: z.number().int().nonnegative(),
    waitingCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    doneCount: z.number().int().nonnegative(),
    stoppedCount: z.number().int().nonnegative(),
    backgroundCount: z.number().int().nonnegative(),
    healthTone: canvasTone,
    statusSummary: z.string(),
    rows: z.array(liveRow),
    listItems: z.array(liveListItem),
    activeListItems: z.array(liveListItem),
    attentionListItems: z.array(liveListItem),
    boardItems: z.array(liveBoardItem),
    statusChart: z.array(liveChartItem),
  }),
  systems: z.object({
    spaceCount: z.number().int().nonnegative(),
    activeSpaces: z.number().int().nonnegative(),
    failingCount: z.number().int().nonnegative(),
    servicesRunning: z.number().int().nonnegative(),
    servicesTotal: z.number().int().nonnegative(),
    servicesLabel: z.string(),
    appsCount: z.number().int().nonnegative(),
    automationsCount: z.number().int().nonnegative(),
    skillsCount: z.number().int().nonnegative(),
    openJobsCount: z.number().int().nonnegative(),
    nominal: z.boolean(),
    healthLabel: z.string(),
    healthTone: canvasTone,
    spaceRows: z.array(liveRow),
    issueRows: z.array(liveRow),
    issueListItems: z.array(liveListItem),
    spaceChart: z.array(liveChartItem),
  }),
  outcomes: z.object({
    total: z.number().int().nonnegative(),
    activeCount: z.number().int().nonnegative(),
    achievedCount: z.number().int().nonnegative(),
    pausedCount: z.number().int().nonnegative(),
    rows: z.array(liveRow),
    listItems: z.array(liveListItem),
    progressChart: z.array(liveChartItem),
  }),
  inbox: z.object({
    total: z.number().int().nonnegative(),
    needsResponseCount: z.number().int().nonnegative(),
    inProgressCount: z.number().int().nonnegative(),
    doneCount: z.number().int().nonnegative(),
    rows: z.array(liveRow),
    listItems: z.array(liveListItem),
    boardItems: z.array(liveBoardItem),
  }),
  plan: z.object({
    total: z.number().int().nonnegative(),
    openCount: z.number().int().nonnegative(),
    doneCount: z.number().int().nonnegative(),
    progressRatio: z.number().min(0).max(1),
    listItems: z.array(liveListItem),
    boardItems: z.array(liveBoardItem),
  }),
  now: z.object({
    iso: z.string(),
    date: z.string(),
    time: z.string(),
  }),
});
export type CanvasLiveBindings = z.infer<typeof canvasLiveBindings>;

export const canvasInteraction = z.object({
  action: z.string(),
  summary: z.string(),
  at: z.string(),
  stateUpdated: z.boolean().optional(),
});
export type CanvasInteraction = z.infer<typeof canvasInteraction>;

export const directorCanvas = z.object({
  title: z.string(),
  subtitle: z.string().nullable(),
  icon: z.string().nullable(),
  surface: surfaceDocument,
  revision: z.number().int().positive(),
  focus: z.boolean(),
  lastInteraction: canvasInteraction.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type DirectorCanvas = z.infer<typeof directorCanvas>;

/** Concise reference of live `$live.*` bindings exposed to every Director Canvas surface. */
export const CANVAS_LIVE_BINDING_REFERENCE: Record<string, string> = {
  "$live.director":
    "name, state, stateLabel, stateTone, harness, model, attention, budgetSpentUsd, budgetCapUsd, budgetLabel, budgetRatio, monthTokens, totalTokens",
  "$live.work":
    "total, activeCount, runningCount, waitingCount, failedCount, doneCount, stoppedCount, backgroundCount, healthTone, statusSummary, rows (table), activeListItems (list: active/waiting/failed only), listItems (list), attentionListItems (list), boardItems (board), statusChart (chart)",
  "$live.systems":
    "spaceCount, activeSpaces, failingCount, servicesRunning, servicesTotal, servicesLabel, appsCount, automationsCount, skillsCount, openJobsCount, nominal, healthLabel, healthTone, spaceRows (table), issueRows (table), issueListItems (list), spaceChart (chart)",
  "$live.outcomes":
    "total, activeCount, achievedCount, pausedCount, rows (table), listItems (list), progressChart (chart: gauge/bar)",
  "$live.inbox":
    "total, needsResponseCount, inProgressCount, doneCount, rows (table), listItems (list), boardItems (board)",
  "$live.plan":
    "total, openCount, doneCount, progressRatio (0..1 progress), listItems (list), boardItems (board)",
  "$live.now": "iso, date, time",
};

const directorCanvasTool = {
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "allow",
} as const;

export const canvasGet = defineTool({
  name: "canvas.get",
  annotations: { readOnlyHint: true },
  description:
    "Read Director's persistent generative UI Canvas in the right sidebar. Pass includeLive: true to include the current $live.* bindings snapshot, or includeBindings: true for the compact $live.* path reference.",
  input: z.object({
    includeLive: z.boolean().default(false),
    includeBindings: z.boolean().default(false),
  }),
  output: z.object({
    canvas: directorCanvas.nullable(),
    live: canvasLiveBindings.optional(),
    bindings: z.record(z.string(), z.string()).optional(),
  }),
  ...directorCanvasTool,
});

export const canvasSet = defineTool({
  name: "canvas.set",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Create or replace Director's live Generative UI Canvas in the right sidebar. Validated with TurnPanel's surface schema against live $live.* state plus your custom surface.data keys. Use $live.* bindings (work, systems, outcomes, inbox, plan, director) so numbers, tables, lists, boards and charts refresh automatically without extra turns. Wire action ids (e.g. set_<key>, update_state, or domain actions) so the person can interact directly.",
  input: z.object({
    title: z.string().trim().min(1).max(120),
    subtitle: z.string().trim().max(240).optional(),
    icon: z.string().trim().max(32).optional(),
    surface: surfaceDocument,
    focus: z.boolean().default(true),
  }),
  output: z.object({
    revision: z.number().int().positive(),
    updatedAt: z.string(),
    units: z.number().int().nonnegative(),
    focused: z.boolean(),
  }),
  ...directorCanvasTool,
  auditInput: ["title", "focus"],
});

export const canvasPatch = defineTool({
  name: "canvas.patch",
  annotations: { destructiveHint: false, openWorldHint: false },
  description:
    "Incrementally update Director's live Canvas in place without redrawing the whole tree. Patch supports { layout?, data?: { key: value | null }, units?: { unitId: { prop: value | null } | null }, root?: Unit }, plus optional title, subtitle, icon and focus.",
  input: z.object({
    title: z.string().trim().min(1).max(120).optional(),
    subtitle: z.string().trim().max(240).nullable().optional(),
    icon: z.string().trim().max(32).nullable().optional(),
    patch: z.record(z.string(), z.unknown()).optional(),
    focus: z.boolean().default(false),
  }),
  output: z.object({
    revision: z.number().int().positive(),
    updatedAt: z.string(),
    units: z.number().int().nonnegative(),
  }),
  ...directorCanvasTool,
  auditInput: ["title", "focus"],
});

export const canvasClear = defineTool({
  name: "canvas.clear",
  annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Clear Director's right-sidebar Canvas back to its empty ambient state.",
  input: z.object({}),
  output: z.object({ cleared: z.literal(true) }),
  ...directorCanvasTool,
});

export const canvasInteract = defineTool({
  name: "canvas.interact",
  annotations: { openWorldHint: false },
  description:
    "Submit a repeatable user interaction (button, choice, compare, board, calendar, poll, map, simulator or form) from Director's live Canvas. Instant set_<key> and update_state actions update Canvas data immediately, and Director is woken with director.canvas_action.",
  input: z.object({
    outcome: z.record(z.string(), z.unknown()),
    revision: z.number().int().positive().optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    summary: z.string(),
    revision: z.number().int().positive(),
    stateUpdated: z.boolean(),
  }),
  access: "self",
  exposure: exposedTo("session"),
  scope: "workspace",
  director: "never",
});
