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
const typography = z.strictObject({
  size: z
    .enum(["micro", "ui", "body", "h3", "h2"])
    .optional()
    .describe("12, 13, 15, 20 or 25px at default zoom. Does not change heading semantics."),
  weight: z.enum(["regular", "medium", "semibold"]).optional(),
  tone: z.enum(["default", "muted", "subtle", "accent", "success", "warning", "danger"]).optional(),
  align: align.optional(),
});
const textProps = typography.extend({
  text: text(),
  variant: z
    .enum(["body", "lead", "label", "value", "caption", "hint"])
    .optional()
    .describe(
      "Use lead for a takeaway, label for a field, value for a key figure, caption for metadata and hint for visible help.",
    ),
});
export type SurfaceTextProps = z.infer<typeof textProps>;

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

/** Either a built-in icon name or a short emoji/symbol (such as "📊", "☕", "🚀"). */
export const iconValueSchema = z.union([
  z.enum(ICONS),
  z
    .string()
    .min(1)
    .max(16)
    .regex(/^[^\sA-Za-z0-9_-]+$/, "Use a built-in icon name or an emoji/symbol."),
]);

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

export const CHART_VARIANTS = [
  "bar",
  "bar-grouped",
  "bar-stacked",
  "area",
  "line",
  "pie",
  "donut",
  "scatter",
  "radar",
  "heatmap",
  "funnel",
  "gauge",
  "range",
] as const;
export type ChartVariant = (typeof CHART_VARIANTS)[number];

export const UNIT_TYPES = [
  "pane",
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
  "diff",
  "quote",
  "timeline",
  "icon",
  "link",
  "badge",
  "metric",
  "list",
  "table",
  "chart",
  "map",
  "compare",
  "board",
  "calendar",
  "simulator",
  "weather",
  "poll",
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

const chartItem = z.strictObject({
  id: id.optional(),
  label: label.min(1),
  value: z.number(),
  detail: text(120).optional(),
});
const chartSeries = z.strictObject({
  id: id.optional(),
  label: label.min(1),
  values: z.array(z.number()).min(1).max(64),
});
const chartPoint = z.strictObject({
  label: label.min(1),
  group: text(60).optional(),
  x: z.number(),
  y: z.number(),
  size: z.number().positive().optional(),
});
const chartBand = z.strictObject({
  label: text(60).min(1),
  low: z.number(),
  mid: z.number(),
  high: z.number(),
});

const paneSpan = z.union([
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
  z.literal(7),
  z.literal(8),
  z.literal(12),
]);

export const UNIT_SPECS: Record<UnitType, UnitSpec> = {
  pane: {
    category: "layout",
    summary:
      "A modular titled pane inside a surface container. In tiled mode it sits on a 12-column bento grid using span (3 to 12); in single mode it flows as a divided section.",
    props: z.strictObject({
      title: label.optional(),
      subtitle: text(180).optional(),
      icon: iconValueSchema.optional(),
      badge: text(40).optional(),
      badgeTone: tone.optional(),
      span: paneSpan.optional(),
    }),
    children: "any",
  },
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
    summary:
      "Equal-width tracks that fit the available space and fill every line. The columns prop sets the maximum per line.",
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
    summary:
      "A semantic heading. Set level for structure and optionally override size, weight, tone or align.",
    props: typography.extend({ text: label, level: z.number().int().min(1).max(3).default(2) }),
  },
  text: {
    category: "content",
    summary:
      "Plain text, no Markdown. Choose body, lead, label, value, caption or hint with variant. Optional size, weight, tone and align overrides.",
    props: textProps,
  },
  code: {
    category: "content",
    summary: "A copyable code or command snippet. Supply raw code without Markdown fences.",
    props: z.strictObject({ code: text().min(1), language: text(30).optional() }),
  },
  diff: {
    category: "content",
    summary: "A tabbed code and diff viewer with copy and wrap toggles.",
    props: z.strictObject({
      title: label.optional(),
      tabs: z
        .array(
          z.strictObject({
            label: label.min(1),
            language: text(30).optional(),
            code: text().optional(),
            lines: z
              .array(
                z.strictObject({
                  type: z.enum(["ctx", "add", "del"]),
                  num: text(16).optional(),
                  text: text(1000),
                }),
              )
              .max(400)
              .optional(),
          }),
        )
        .min(1)
        .max(12),
    }),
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
    summary: "An emoji/symbol or a glyph from the built-in set.",
    props: z.strictObject({ name: iconValueSchema, label: label.optional(), tone: tone.optional() }),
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
    summary:
      "One number with its label, optional emoji/icon, unit, change, tone and optional scrubbable sparkline.",
    props: z.strictObject({
      label,
      icon: iconValueSchema.optional(),
      value: z.union([z.string().max(60), z.number()]),
      unit: text(20).optional(),
      change: text(40).optional(),
      tone: tone.optional(),
      sparkline: z.array(z.number()).min(2).max(60).optional(),
      sparklineLabels: z.array(text(40)).max(60).optional(),
    }),
  },
  list: {
    category: "content",
    summary: "Rows with a title, optional emoji/icon and one line of detail.",
    props: z.strictObject({
      items: z
        .array(
          z.strictObject({
            title: label,
            detail: text(300).optional(),
            icon: iconValueSchema.optional(),
            badge: text(40).optional(),
          }),
        )
        .max(L.maxRows),
      empty: label.optional(),
    }),
  },
  table: {
    category: "content",
    summary:
      "Interactive rows and columns with search, column sorting, optional filter pills, expandable detail, CSV export, and optional selection action.",
    props: z.strictObject({
      columns: z
        .array(
          z.strictObject({
            key: id,
            label,
            align: z.enum(["start", "end"]).optional(),
            mono: z.boolean().optional(),
            badge: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(L.maxColumns),
      rows: z.array(z.record(z.string(), cell)).max(L.maxRows),
      caption: label.optional(),
      searchable: z.boolean().optional(),
      sortable: z.boolean().optional(),
      filterKey: id.optional(),
      detailKey: id.optional(),
      selectable: z.boolean().optional(),
      exportable: z.boolean().optional(),
      action: action.optional(),
      actionLabel: label.optional(),
    }),
  },
  chart: {
    category: "content",
    summary:
      "Interactive chart in TurnPanel's palette. Supports bar (default signed horizontal), bar-grouped, bar-stacked, area, line, pie, donut, scatter, radar, heatmap, funnel, gauge and range.",
    props: z
      .strictObject({
        title: label.min(1),
        variant: z.enum(CHART_VARIANTS).optional(),
        unit: text(40).optional(),
        items: z.array(chartItem).min(1).max(32).optional(),
        categories: z.array(text(60)).min(1).max(64).optional(),
        series: z.array(chartSeries).min(1).max(8).optional(),
        points: z.array(chartPoint).min(1).max(120).optional(),
        xLabel: label.optional(),
        yLabel: label.optional(),
        axes: z.array(text(40)).min(3).max(12).optional(),
        days: z.array(text(20)).min(1).max(14).optional(),
        hours: z.array(text(20)).min(1).max(24).optional(),
        matrix: z.array(z.array(z.number()).min(1).max(24)).min(1).max(14).optional(),
        bands: z.array(chartBand).min(2).max(64).optional(),
        action: action.optional(),
      })
      .refine((p) => {
        const v = p.variant ?? "bar";
        if (v === "bar" || v === "pie" || v === "donut" || v === "funnel" || v === "gauge")
          return Array.isArray(p.items) && p.items.length > 0;
        if (v === "bar-grouped" || v === "bar-stacked" || v === "area" || v === "line")
          return Array.isArray(p.categories) && Array.isArray(p.series) && p.series.length > 0;
        if (v === "scatter") return Array.isArray(p.points) && p.points.length > 0;
        if (v === "radar") return Array.isArray(p.axes) && Array.isArray(p.series) && p.series.length > 0;
        if (v === "heatmap")
          return Array.isArray(p.days) && Array.isArray(p.hours) && Array.isArray(p.matrix);
        if (v === "range") return Array.isArray(p.bands) && p.bands.length >= 2;
        return false;
      }, "Provide the data fields matching the chart variant (items for bar/pie/donut/funnel/gauge, categories+series for area/line/bar-grouped/bar-stacked, points for scatter, axes+series for radar, days+hours+matrix for heatmap, bands for range)."),
  },
  map: {
    category: "content",
    summary:
      "Interactive OpenStreetMap explorer with pan, zoom, theme-matched tiles, category filters, optional route polyline, searchable list, popups, and optional location selection action.",
    props: z.strictObject({
      title: label.optional(),
      center: z
        .strictObject({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) })
        .optional(),
      zoom: z.number().int().min(2).max(18).optional(),
      places: z
        .array(
          z.strictObject({
            id: text(64).min(1),
            name: label.min(1),
            lat: z.number().min(-85).max(85),
            lng: z.number().min(-180).max(180),
            icon: iconValueSchema.optional(),
            category: text(40).optional(),
            address: text(180).optional(),
            note: text(300).optional(),
            walkMin: z.number().nonnegative().optional(),
          }),
        )
        .min(1)
        .max(100),
      route: z.array(text(64)).max(50).optional(),
      action: action.optional(),
      selectLabel: label.optional(),
    }),
  },
  compare: {
    category: "content",
    summary:
      "Side-by-side comparison cards with a Differences-only toggle, recommended highlight, and optional choice action.",
    props: z.strictObject({
      options: z
        .array(
          z.strictObject({
            id: text(64).min(1),
            name: label.min(1),
            icon: iconValueSchema.optional(),
            price: text(40).optional(),
            tag: text(40).optional(),
            recommended: z.boolean().optional(),
            specs: z.record(z.string().max(60), text(200)),
          }),
        )
        .min(2)
        .max(6),
      selected: text(64).optional(),
      action: action.optional(),
    }),
  },
  board: {
    category: "content",
    summary:
      "Interactive task board that switches between Kanban columns and Checklist view, with progress bar, moving items, optional inline add, and optional action.",
    props: z.strictObject({
      items: z
        .array(
          z.strictObject({
            id: text(64).min(1),
            title: label.min(1),
            status: z.enum(["todo", "in_progress", "done"]),
            priority: z.enum(["Low", "Medium", "High"]).optional(),
          }),
        )
        .max(100),
      defaultView: z.enum(["kanban", "checklist"]).optional(),
      allowAdd: z.boolean().optional(),
      action: action.optional(),
    }),
  },
  calendar: {
    category: "content",
    summary:
      "Interactive month calendar with event indicators, day agenda, and selectable time slots that report action when confirmed.",
    props: z.strictObject({
      year: z.number().int().min(1970).max(2100),
      month: z.number().int().min(1).max(12),
      timezone: text(60).optional(),
      selectedDay: z.number().int().min(1).max(31).optional(),
      events: z
        .array(
          z.strictObject({
            day: z.number().int().min(1).max(31),
            time: text(24),
            title: label.min(1),
            who: text(120).optional(),
          }),
        )
        .max(120)
        .optional(),
      slots: z.array(text(24)).max(24).optional(),
      action: action.optional(),
      confirmLabel: label.optional(),
    }),
  },
  simulator: {
    category: "content",
    summary:
      "Interactive what-if calculator pairing sliders and toggles with live linear cost or capacity outputs and an optional apply action.",
    props: z.strictObject({
      controls: z
        .array(
          z.strictObject({
            name,
            label: label.min(1),
            kind: z.enum(["slider", "toggle"]),
            min: z.number().optional(),
            max: z.number().optional(),
            step: z.number().positive().optional(),
            value: z.union([z.number(), z.boolean()]),
            unit: text(24).optional(),
            hint: text(160).optional(),
          }),
        )
        .min(1)
        .max(12),
      outputs: z
        .array(
          z.strictObject({
            label: label.min(1),
            base: z.number().optional(),
            terms: z.array(
              z.strictObject({
                control: name,
                multiplier: z.number(),
                when: z.boolean().optional(),
              }),
            ),
            prefix: text(12).optional(),
            unit: text(24).optional(),
            primary: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(8),
      action: action.optional(),
      submitLabel: label.optional(),
    }),
  },
  weather: {
    category: "content",
    summary:
      "Interactive multi-day weather forecast where clicking a day updates its hourly curve and conditions.",
    props: z.strictObject({
      location: label.min(1),
      unit: z.enum(["F", "C"]).optional(),
      hourlyLabels: z.array(text(16)).max(24).optional(),
      days: z
        .array(
          z.strictObject({
            day: text(20).min(1),
            icon: iconValueSchema.optional(),
            condition: text(60).min(1),
            high: z.number(),
            low: z.number(),
            humidity: text(20).optional(),
            wind: text(30).optional(),
            rain: text(20).optional(),
            hourly: z.array(z.number()).min(2).max(24).optional(),
          }),
        )
        .min(1)
        .max(10),
    }),
  },
  poll: {
    category: "content",
    summary:
      "Interactive vote bar poll. Clicking an option updates percentages and optionally reports action.",
    props: z.strictObject({
      question: label.optional(),
      options: z
        .array(
          z.strictObject({
            id: text(64).min(1),
            label: label.min(1),
            icon: iconValueSchema.optional(),
            votes: z.number().int().nonnegative().default(0),
          }),
        )
        .min(2)
        .max(10),
      action: action.optional(),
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

/** Rich interactive content units that report an action or form outcome when given an `action` prop. */
export const INTERACTIVE_WIDGET_TYPES: readonly UnitType[] = [
  "chart",
  "table",
  "map",
  "compare",
  "board",
  "calendar",
  "simulator",
  "poll",
];
