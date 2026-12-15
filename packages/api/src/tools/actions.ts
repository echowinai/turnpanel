import { z } from "zod";
import { ACTION_ICONS } from "../actions.js";
import { defineTool, exposedTo } from "../tool.js";

/**
 * The action registry (actions.md) as tools: what a caller may offer the person it acts for, and a way to do one
 * in that person's open TurnPanel window. Both act only on the caller's own person (`self`).
 */

export const actionInfo = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string(),
  icon: z.enum(ACTION_ICONS),
  kind: z.enum(["navigate", "dialog"]),
  /** It works in a space: `spaceId` in params, or the caller's own space. */
  space: z.boolean(),
  /** JSON Schema of the params (every value is a string). */
  params: z.record(z.string(), z.unknown()),
});
export type ActionInfo = z.infer<typeof actionInfo>;

export const actionsList = defineTool({
  name: "actions.list",
  annotations: { readOnlyHint: true },
  description:
    'List the actions you can offer the person you act for: TurnPanel pages and dialogs, with their params. Show one as a button in your reply with <action id="spaces.new" label="Create a space" /> (params as attributes), or open it for them now with actions.run.',
  input: z.object({
    /** Only actions whose id, label or description contain this. */
    search: z.string().max(100).optional(),
  }),
  output: z.object({ items: z.array(actionInfo) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "workspace",
});

export const actionsRun = defineTool({
  name: "actions.run",
  description:
    "Do an action in the TurnPanel window of the person you act for: take them to a page or open a dialog (ids from actions.list). It reaches only their own windows that are showing. The result says whether any did, and gives the link to show them when none is open.",
  input: z.object({
    id: z.string().max(100),
    params: z.record(z.string(), z.string().max(2000)).optional(),
    /** Whose window: only the person you act for. Leave it out. */
    personId: z.string().optional(),
  }),
  output: z.object({
    /** At least one of the person's TurnPanel windows was open to receive it. */
    delivered: z.boolean(),
    /** How many of their windows were open. */
    windows: z.number().int().nonnegative(),
    /** The page that does the action, to show the person as a link. */
    link: z.string(),
    /** The same as a full address, when the server knows its own. */
    url: z.string().optional(),
    message: z.string(),
  }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session", "key", "job", "run", "app"),
  scope: "workspace",
  auditInput: ["id"],
});
