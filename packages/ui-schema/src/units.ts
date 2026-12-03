import { z } from "zod";
import { ID_PATTERN, SURFACE_LIMITS as L } from "./limits.js";

/**
 * The units (surfaces.md §2): the whole vocabulary of a surface. Each has a strict prop schema, so an unknown
 * prop is an error the agent can fix rather than something silently dropped. There is no colour, class or CSS
 * property anywhere: units render in the workspace's design language.
 */

const text = (max: number = L.maxTextLength) => z.string().max(max);
const label = text(120);
const id = z.string().regex(ID_PATTERN, "Use lowercase letters, digits, - and _, starting with a letter.");
const name = id.describe("The name this input reports its value under.");
const action = id.describe("The outcome id reported to the agent when the person acts.");
const gap = z.enum(["xs", "sm", "md", "lg"]);
const tone = z.enum(["neutral", "info", "success", "warning", "danger", "accent"]);
const align = z.enum(["start", "center", "end"]);

/**
 * Only https links leave TurnPanel; a surface can't open file:, javascript: or a loopback address. The cap
 * is the common server URL limit, since OAuth sign-in links that list every scope run to several thousand.
 */
export const hrefSchema = z
  .string()
  .max(8192)
  .regex(/^https:\/\/[^\s"'<>]+$/, "Links must be https:// addresses.");
/** A file in the space. Parent folders are refused so a path can't climb out. */
export const spacePathSchema = z
  .string()
  .min(1)
  .max(500)
  .refine((p) => !p.split("/").includes(".."), "A path can't contain .. segments.")
  .refine((p) => !p.includes("\0"), "A path can't contain a null byte.");
/**
 * A registered action (actions.md): its id and flat string params. Whether the id exists and the params fit is the
 * UI's to say, from the action registry; a button for one it can't do is drawn dimmed with the reason.
 */
export const runSchema = z.strictObject({
  id: z
    .string()
    .max(100)
    .regex(/^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)*$/, "An action id is <area>.<verb>, such as spaces.new."),
  params: z.record(z.string().max(64), z.string().max(2000)).optional(),
  /** Why the tag that made this button couldn't be read (its params weren't JSON); the button is inert. */
  problem: z.string().max(200).optional(),
});

/** A TurnPanel page, such as /s/spc_x/jobs. */
export const routeSchema = z
  .string()
  .max(500)
  .regex(/^\/(?!\/)[A-Za-z0-9/_\-.~?=&#%]*$/, "A route starts with one / and names a TurnPanel page.");

export const ICONS = [
  "check",
  "close",
  "plus",
  "minus",
  "info",
  "warning",
  "error",
  "search",
  "settings",
  "refresh",
  "download",
  "upload",
  "play",
  "pause",
  "lock",
  "key",
  "user",
  "folder",
  "document",
  "chart",
  "bolt",
  "cloud",
  "globe",
  "link",
  "trash",
  "pencil",
  "eye",
  "clock",
  "bell",
  "star",
  "shield",
  "sparkles",
] as const;
export type IconName = (typeof ICONS)[number];

const option = z.strictObject({
  value: text(200),
  label,
  description: text(200).optional(),
  disabled: z.boolean().optional(),
});
const options = z.array(option).min(1).max(L.maxOptions);
const cell = z.union([z.string().max(L.maxTextLength), z.number(), z.boolean(), z.null()]);

const unitCategory = z.enum(["layout", "content", "state", "input", "trusted"]);
export type UnitCategory = z.infer<typeof unitCategory>;

interface UnitSpec {
  category: UnitCategory;
  /** One sentence for agents: what the unit does. */
  summary: string;
  props: z.ZodType;
  childCount?: { min: number; max: number };
  /** Which types may sit directly inside it; undefined means it is a leaf. */
  children?: "any" | readonly UnitType[];
}

const none = z.strictObject({});

export const UNIT_TYPES = [
  "stack",
  "column",
  "columns",
  "row",
  "grid",
  "section",
  "card",
  "divider",
  "tabs",
  "dialog",
  "disclosure",
  "heading",
  "text",
  "code",
  "quote",
  "timeline",
  "icon",
  "link",
  "badge",
  "metric",
  "list",
  "table",
  "chart",
  "fields",
  "tooltip",
  "banner",
  "image",
  "video",
  "app",
  "progress",
  "spinner",
  "skeleton",
  "empty",
  "error",
  "retry",
  "button",
  "confirm",
  "input",
  "textarea",
  "select",
  "choice",
  "toggle",
  "slider",
  "secret",
  "connect",
  "approve",
  "setting",
] as const;
export type UnitType = (typeof UNIT_TYPES)[number];

const columnProps = z.strictObject({ gap: gap.optional(), align: align.optional() });

export const UNIT_SPECS: Record<UnitType, UnitSpec> = {
  stack: {
    category: "layout",
    summary: "Children in a vertical column.",
    props: columnProps,
    children: "any",
  },
  column: {
    category: "layout",
    summary: "A vertical group, equivalent to stack. Use to group related content in one pane.",
    props: columnProps,
    children: "any",
  },
  columns: {
    category: "layout",
    summary: "Two panes that stack in reading order when narrow. Optionally make either pane wider.",
    props: z.strictObject({
      ratio: z.enum(["equal", "wide-start", "wide-end"]).optional(),
      gap: gap.optional(),
    }),
    children: "any",
    childCount: { min: 2, max: 2 },
  },
  row: {
    category: "layout",
    summary:
      "Children side by side, wrapping as needed. Set stackOnNarrow for a vertical arrangement in narrow panes.",
    props: z.strictObject({
      gap: gap.optional(),
      align: align.optional(),
      justify: z.enum(["start", "center", "end", "between"]).optional(),
      stackOnNarrow: z.boolean().optional(),
    }),
    children: "any",
  },
  grid: {
    category: "layout",
    summary: "Equal-width tracks that fit the available space. The columns prop sets the maximum.",
    props: z.strictObject({ columns: z.number().int().min(1).max(6).default(2), gap: gap.optional() }),
    children: "any",
  },
  section: {
    category: "layout",
    summary: "A titled group.",
    props: z.strictObject({ title: label.optional() }),
    children: "any",
  },
  card: {
    category: "layout",
    summary: "A grouped block on its own tone. Never put a card inside a card.",
    props: z.strictObject({ title: label.optional() }),
    children: "any",
  },
  divider: { category: "layout", summary: "A thin rule between groups.", props: none },
  tabs: {
    category: "layout",
    summary: "One visible section at a time; each child section's title is its tab.",
    props: z.strictObject({ selected: id.optional() }),
    children: ["section"],
  },
  dialog: {
    category: "layout",
    summary: "A modal opened by a trigger button; the children are its body.",
    props: z.strictObject({ title: label, trigger: label }),
    children: "any",
  },
  disclosure: {
    category: "layout",
    summary: "An expandable section for supporting details, collapsed by default.",
    props: z.strictObject({ label: label.min(1) }),
    children: "any",
  },
  heading: {
    category: "content",
    summary: "A heading.",
    props: z.strictObject({ text: label, level: z.number().int().min(1).max(3).default(2) }),
  },
  text: {
    category: "content",
    summary: "A paragraph of plain text. No Markdown.",
    props: z.strictObject({ text: text(), tone: z.enum(["default", "muted"]).optional() }),
  },
  code: {
    category: "content",
    summary: "A copyable code or command snippet. Supply raw code without Markdown fences.",
    props: z.strictObject({ code: text().min(1), language: text(30).optional() }),
  },
  quote: {
    category: "content",
    summary: "A verbatim excerpt with optional attribution and an HTTPS source link.",
    props: z.strictObject({
      text: text().min(1),
      source: label.min(1).optional(),
      href: hrefSchema.optional(),
    }),
  },
  timeline: {
    category: "content",
    summary: "Milestones in the supplied order, with optional dates, details and statuses.",
    props: z.strictObject({
      items: z
        .array(
          z.strictObject({
            title: label.min(1),
            when: text(60).optional(),
            detail: text(500).optional(),
            status: z.enum(["planned", "in_progress", "done", "blocked"]).optional(),
          }),
        )
        .min(1)
        .max(24),
    }),
  },
  icon: {
    category: "content",
    summary: "A glyph from the built-in set.",
    props: z.strictObject({ name: z.enum(ICONS), label: label.optional(), tone: tone.optional() }),
  },
  link: {
    category: "content",
    summary: "A link to an https page, a file in the space, or a TurnPanel page.",
    props: z.strictObject({
      text: label,
      href: hrefSchema.optional(),
      path: spacePathSchema.optional(),
      route: routeSchema.optional(),
    }),
  },
  badge: {
    category: "content",
    summary: "A short status word with a tone.",
    props: z.strictObject({ text: text(40), tone: tone.optional() }),
  },
  metric: {
    category: "content",
    summary: "One number with its label, unit and change.",
    props: z.strictObject({
      label,
      value: z.union([z.string().max(60), z.number()]),
      unit: text(20).optional(),
      change: text(40).optional(),
      tone: tone.optional(),
    }),
  },
  list: {
    category: "content",
    summary: "Rows with a title and one line of detail.",
    props: z.strictObject({
      items: z
        .array(
          z.strictObject({
            title: label,
            detail: text(300).optional(),
            icon: z.enum(ICONS).optional(),
            badge: text(40).optional(),
          }),
        )
        .max(L.maxRows),
      empty: label.optional(),
    }),
  },
  table: {
    category: "content",
    summary: "Rows and columns. Each row's cells are keyed by column key.",
    props: z.strictObject({
      columns: z
        .array(
          z.strictObject({
            key: id,
            label,
            align: z.enum(["start", "end"]).optional(),
            mono: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(L.maxColumns),
      rows: z.array(z.record(z.string(), cell)).max(L.maxRows),
      caption: label.optional(),
    }),
  },
  chart: {
    category: "content",
    summary: "A horizontal bar chart for comparing numeric values. Signed values share a zero baseline.",
    props: z.strictObject({
      title: label.min(1),
      unit: text(40).optional(),
      items: z
        .array(z.strictObject({ label: label.min(1), value: z.number() }))
        .min(1)
        .max(24),
    }),
  },
  fields: {
    category: "content",
    summary:
      "Labelled values (`items`) and/or a form: put input units inside and a button with `submit: true`, and the button reports their values.",
    props: z.strictObject({
      items: z
        .array(z.strictObject({ label, value: text(500), mono: z.boolean().optional() }))
        .max(L.maxRows)
        .optional(),
    }),
    children: "any",
  },
  tooltip: {
    category: "content",
    summary: "Extra words on hover or focus for one child. Never the only copy of something important.",
    props: z.strictObject({ text: text(200) }),
    children: "any",
  },
  banner: {
    category: "content",
    summary: "A notice with a tone.",
    props: z.strictObject({ text: text(), title: label.optional(), tone: tone.optional() }),
  },
  image: {
    category: "content",
    summary: "An image from the space's files.",
    props: z.strictObject({ path: spacePathSchema, alt: text(200), caption: text(200).optional() }),
  },
  video: {
    category: "content",
    summary: "A video from the space's files.",
    props: z.strictObject({ path: spacePathSchema, caption: text(200).optional() }),
  },
  app: {
    category: "content",
    summary: "An installed app, inline.",
    props: z.strictObject({
      appId: z.string().min(1).max(100),
      view: id.optional(),
      props: z.record(z.string(), z.unknown()).optional(),
    }),
  },
  progress: {
    category: "state",
    summary: "A progress bar. Leave `value` out when the total isn't known.",
    props: z.strictObject({ label, value: z.number().min(0).max(1).optional() }),
  },
  spinner: { category: "state", summary: "Work is happening.", props: z.strictObject({ label }) },
  skeleton: {
    category: "state",
    summary: "The shape of content that is loading.",
    props: z.strictObject({ lines: z.number().int().min(1).max(10).default(3) }),
  },
  empty: {
    category: "state",
    summary: "Nothing to show yet, and what to do about it.",
    props: z.strictObject({ title: label, detail: text(300).optional() }),
  },
  error: {
    category: "state",
    summary: "What went wrong and what to do next.",
    props: z.strictObject({ title: label, detail: text(500).optional() }),
  },
  retry: {
    category: "state",
    summary: "A button that reports `action` so the agent can try again.",
    props: z.strictObject({ label: label.default("Try again"), action }),
  },
  button: {
    category: "input",
    summary:
      "Reports `action` (with `value`) when pressed, or opens a link: give `href`, `path` or `route` instead of `action`, or `run: { id, params? }` to do a registered TurnPanel action (actions.md; an empty label takes the action's own). With `submit: true` inside a `fields` unit it reports the unit's input values.",
    props: z
      .strictObject({
        label,
        action: action.optional(),
        value: z.union([z.string().max(500), z.number(), z.boolean()]).optional(),
        href: hrefSchema.optional(),
        path: spacePathSchema.optional(),
        route: routeSchema.optional(),
        run: runSchema.optional(),
        variant: z.enum(["primary", "secondary"]).optional(),
        submit: z.boolean().optional(),
        disabled: z.boolean().optional(),
        /** Why the button can't be used (an inline tag whose target couldn't be read); it is drawn inert. */
        problem: z.string().max(200).optional(),
      })
      .refine((p) => {
        const targets = [p.action, p.href, p.path, p.route, p.run].filter((v) => v !== undefined).length;
        return targets === 1 || (targets === 0 && p.problem !== undefined);
      }, "Give a button exactly one of action, href, path, route or run."),
  },
  confirm: {
    category: "input",
    summary: "A button that asks first. Reports `action` only when the person confirms.",
    props: z.strictObject({
      label,
      title: label,
      message: text(500).optional(),
      confirmLabel: label.optional(),
      action,
      tone: z.enum(["normal", "danger"]).optional(),
    }),
  },
  input: {
    category: "input",
    summary: "A one-line field.",
    props: z.strictObject({
      name,
      label,
      value: text(500).optional(),
      placeholder: text(200).optional(),
      type: z.enum(["text", "email", "number", "url"]).optional(),
      required: z.boolean().optional(),
    }),
  },
  textarea: {
    category: "input",
    summary: "A multi-line field.",
    props: z.strictObject({
      name,
      label,
      value: text().optional(),
      placeholder: text(200).optional(),
      required: z.boolean().optional(),
    }),
  },
  select: {
    category: "input",
    summary: "A drop-down of options.",
    props: z.strictObject({
      name,
      label,
      options,
      value: text(200).optional(),
      required: z.boolean().optional(),
    }),
  },
  choice: {
    category: "input",
    summary:
      "A set of options; choosing one reports `action` with its value at once. With `reply: true` it sends the value as the person's message.",
    props: z.strictObject({
      name,
      label: label.optional(),
      options: options.max(12),
      action: action.optional(),
      reply: z.boolean().optional(),
    }),
  },
  toggle: {
    category: "input",
    summary: "An on/off switch.",
    props: z.strictObject({ name, label, value: z.boolean().optional() }),
  },
  slider: {
    category: "input",
    summary: "A number in a range.",
    props: z.strictObject({
      name,
      label,
      min: z.number(),
      max: z.number(),
      step: z.number().positive().optional(),
      value: z.number().optional(),
    }),
  },
  secret: {
    category: "trusted",
    summary:
      "Saves a value as a secret. The agent never sees the value and is told only that it was saved (trusted unit turnpanel.secret).",
    props: z.strictObject({
      name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "Secret names are UPPER_SNAKE_CASE."),
      label,
      scope: z.enum(["space", "personal"]),
      reason: text(300).optional(),
    }),
  },
  connect: {
    category: "trusted",
    summary: "Starts an integration's setup (trusted unit turnpanel.connect).",
    props: z.strictObject({ integration: z.string().min(1).max(100), label: label.optional() }),
  },
  approve: {
    category: "trusted",
    summary:
      "A consequential confirmation bound to one exact action, with the rights of the person who presses it (trusted unit turnpanel.approve).",
    props: z.strictObject({
      title: label,
      detail: text(500),
      /** The exact action being approved, in words; it is shown and recorded unchanged. */
      subject: text(300),
      approveLabel: label.optional(),
      declineLabel: label.optional(),
    }),
  },
  setting: {
    category: "trusted",
    summary: "Changes one declared setting the person may change (trusted unit turnpanel.setting).",
    props: z.strictObject({
      key: z.string().min(1).max(100),
      label,
      value: z.union([z.string().max(200), z.number(), z.boolean()]),
    }),
  },
};

export const unitTypeSchema = z.enum(UNIT_TYPES);

/** Units that send an outcome to the agent when a person acts on them. */
export const INPUT_UNIT_TYPES: readonly UnitType[] = UNIT_TYPES.filter(
  (t) => UNIT_SPECS[t].category === "input" || UNIT_SPECS[t].category === "trusted",
);
