import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";

/**
 * Surfaces (surfaces.md): the one way an agent shows UI inside a job. The document's shape and rules live in
 * `@turnpanel/ui-schema`, which validates it on the server; here it is an opaque object so the API contract
 * doesn't depend on the renderer's package.
 */

export const SURFACE_ID = z.string().regex(/^srf_[0-9a-z]{26}$/);

const surfaceDocument = z
  .record(z.string(), z.unknown())
  .describe(
    "{ version: 1, root: Unit, data?: {} }. A unit is { type, id?, ...props, children? }. Call ui.describe for examples and unit props; a string starting with $ reads from data.",
  );

export const uiDescribe = defineTool({
  name: "ui.describe",
  description:
    "List the components for ui.show and see example surfaces. Pass type to get one component's props.",
  input: z.object({ type: z.string().max(64).optional() }),
  output: z.object({
    units: z.array(
      z.object({
        type: z.string(),
        category: z.string(),
        summary: z.string(),
        childCount: z.object({ min: z.number(), max: z.number() }).optional(),
        children: z.union([z.literal("any"), z.array(z.string())]).optional(),
        props: z.record(z.string(), z.unknown()).optional(),
      }),
    ),
    examples: z.array(z.object({ title: z.string(), surface: surfaceDocument })).optional(),
  }),
  access: "act",
  exposure: exposedTo("job", "run"),
  scope: "space",
});

export const uiShow = defineTool({
  name: "ui.show",
  description:
    "Enhance a reply with a TurnPanel Surface when a visual layout, interaction or live progress helps the person. Returns surfaceId; the person's answer arrives as the next message and as a surface.result event. The result says whether anyone was looking. For a short reply chip or a link, plain tags in your message are enough.",
  input: z.object({
    surface: surfaceDocument,
    title: z.string().max(120).optional(),
    /** For a program run: the job to show it in. A job's own calls need not say. */
    jobId: z.string().optional(),
  }),
  output: z.object({ surfaceId: SURFACE_ID, seen: z.boolean() }),
  access: "act",
  exposure: exposedTo("job", "run"),
  scope: "space",
  auditInput: ["title"],
});

export const uiUpdate = defineTool({
  name: "ui.update",
  description:
    "Change a surface you showed, in place: patch is { data?: {key: value|null}, units?: {unitId: {prop: value|null} | null}, root?: Unit }. Give units an id if you will update them.",
  input: z.object({
    surfaceId: SURFACE_ID,
    patch: z.record(z.string(), z.unknown()),
    jobId: z.string().optional(),
  }),
  output: z.object({ seen: z.boolean() }),
  access: "act",
  exposure: exposedTo("job", "run"),
  scope: "space",
});

export const uiRespond = defineTool({
  name: "ui.respond",
  description:
    "Report what a person did on a surface: a button, a choice, a form, or a trusted unit's outcome. The first answer wins.",
  input: z.object({
    jobId: z.string(),
    surfaceId: SURFACE_ID,
    outcome: z.record(z.string(), z.unknown()),
  }),
  output: z.object({ recorded: z.boolean(), answeredBy: z.string().nullable() }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
});
