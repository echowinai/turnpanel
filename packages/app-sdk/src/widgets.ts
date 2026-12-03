import { createElement as h, type ReactElement, type ReactNode, useId, useState } from "react";

/**
 * The right sidebar's compact widget building blocks (screens.md, "Widgets"; apps.md section 2). Built-in widgets
 * and app widgets draw with the same pieces, styled by the `tp-widget` and `tp-w*` classes of the host's
 * stylesheet and the base stylesheet apps get. Every graphic carries its meaning as text for screen readers and on
 * hover, so a widget can show a bar, a ring or an icon where it used to need a sentence.
 */

/** Colour only says state: `primary` is the usual fill, `success`, `warning` and `error` the states. */
export type WidgetTone = "neutral" | "primary" | "success" | "warning" | "error";

const clamp = (value: number) => Math.max(0, Math.min(100, value));
const known = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * The tone of a fill level: `base` below `warn`, warning from it, error from `error`. Whole percents, so a reading
 * wobbling around a threshold settles with the number shown.
 */
export function widgetTone(
  pct: number | null | undefined,
  { warn = 70, error = 90, base = "primary" }: { warn?: number; error?: number; base?: WidgetTone } = {},
): WidgetTone {
  if (!known(pct)) return "neutral";
  const value = Math.round(clamp(pct));
  return value >= error ? "error" : value >= warn ? "warning" : base;
}

/** Small line glyphs the frame draws itself, so an app needs no icon set for them. */
const glyph = (...paths: string[]): ReactElement =>
  h(
    "svg",
    {
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
      focusable: false,
    },
    ...paths.map((d) => h("path", { key: d, d })),
  );
export const ClockGlyph = (): ReactElement =>
  glyph("M8 1.75a6.25 6.25 0 1 0 0 12.5 6.25 6.25 0 0 0 0-12.5Z", "M8 4.75V8l2.25 1.5");
export const WarningGlyph = (): ReactElement =>
  glyph("M8 2.25 14.5 13.5h-13L8 2.25Z", "M8 6.5v3", "M8 11.5v.01");
const ChevronGlyph = (): ReactElement => glyph("M4 6l4 4 4-4");

export interface WidgetFrameProps {
  title: string;
  /** Quiet controls in the title row: an updated indicator, a refresh button. */
  actions?: ReactNode;
  /** The collapsed view: rows, bars and rings that fit in a small height. */
  children?: ReactNode;
  busy?: boolean;
  /**
   * Secondary details (exact times, emails, sizes), shown in place under the collapsed view when the person opens
   * them with the chevron in the title row. Leave out for a widget with nothing more to say.
   */
  details?: ReactNode;
  /** Controlled open state; leave out to let the frame keep it. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?(open: boolean): void;
}

/** The sidebar's flat surface, compact title row and quiet actions, with details that expand in place. */
export function WidgetFrame({
  title,
  actions,
  children,
  busy,
  details,
  open,
  defaultOpen = false,
  onOpenChange,
}: WidgetFrameProps): ReactElement {
  const [own, setOwn] = useState(defaultOpen);
  const shown = open ?? own;
  const id = useId();
  const toggle = () => {
    const next = !shown;
    if (open === undefined) setOwn(next);
    onOpenChange?.(next);
  };
  const hasDetails = details !== undefined && details !== null && details !== false;
  const toggleLabel = `${shown ? "Hide" : "Show"} ${title} details`;
  return h(
    "section",
    { "aria-label": title, "aria-busy": busy, className: "tp-widget" },
    h(
      "header",
      { className: "tp-widget-header" },
      h("h3", { title }, title),
      actions || hasDetails
        ? h(
            "div",
            { className: "tp-widget-actions" },
            actions,
            hasDetails
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "tp-widget-toggle",
                    "aria-expanded": shown,
                    "aria-controls": id,
                    "aria-label": toggleLabel,
                    title: toggleLabel,
                    onClick: toggle,
                  },
                  h(ChevronGlyph),
                )
              : null,
          )
        : null,
    ),
    h("div", { className: "tp-widget-body" }, children),
    hasDetails && shown ? h("div", { id, className: "tp-widget-details" }, details) : null,
  );
}

export interface WidgetBarProps {
  /** 0 to 100, or null when it isn't known: the track stays empty and the number says so. */
  value: number | null | undefined;
  /** The whole meaning, for screen readers and the tooltip: "Session usage 62%, resets 21:00". */
  label: string;
  /** A glyph before the caption (an `<svg>`), decorative: `label` says what it means. */
  icon?: ReactNode;
  /** What the bar measures, written out ("CPU", "Memory", "5 hours"), on the line above the bar. */
  caption?: string;
  /** Quiet secondary text before the number, such as a size ("4.1 GB / 16 GB") or a reset ("4h 12m"). */
  aside?: ReactNode;
  tone?: WidgetTone;
  /** The number at the end of the text line; defaults to the whole percent. */
  valueText?: string;
}

/**
 * One reading on two lines: the icon, caption, aside and number on a text line, then a thin bar across the whole
 * width under it, so bars line up and keep the same length whatever their text.
 */
export function WidgetBar({
  value,
  label,
  icon,
  caption,
  aside,
  tone,
  valueText,
}: WidgetBarProps): ReactElement {
  const has = known(value);
  const pct = has ? Math.round(clamp(value)) : 0;
  return h(
    "div",
    { className: "tp-wbar", "data-tone": tone ?? widgetTone(has ? pct : null), title: label },
    h(
      "div",
      { className: "tp-wbar-head", "aria-hidden": true },
      icon ? h("span", { className: "tp-wbar-icon" }, icon) : null,
      h("span", { className: "tp-wbar-caption" }, caption),
      aside ? h("span", { className: "tp-wbar-aside" }, aside) : null,
      h("span", { className: "tp-wnum" }, valueText ?? (has ? `${pct}%` : "–")),
    ),
    h(
      "div",
      {
        role: "meter",
        "aria-label": label,
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": pct,
        "aria-valuetext": has ? undefined : "Not reported",
        className: "tp-wbar-track",
      },
      h("div", { className: "tp-wbar-fill", style: { width: `${pct}%` } }),
    ),
  );
}

export interface WidgetRingProps {
  value: number | null | undefined;
  /** The whole meaning, as for a bar. */
  label: string;
  /** A short word under the ring ("CPU"), decorative. */
  caption?: string;
  tone?: WidgetTone;
  /** Diameter in CSS pixels; 32 by default. */
  size?: number;
}

const RING_R = 15;
const RING_LEN = 2 * Math.PI * RING_R;

/** A small ring with the whole percent inside, for a row of readings side by side. */
export function WidgetRing({ value, label, caption, tone, size = 32 }: WidgetRingProps): ReactElement {
  const has = known(value);
  const pct = has ? Math.round(clamp(value)) : 0;
  return h(
    "div",
    {
      role: "meter",
      "aria-label": label,
      "aria-valuemin": 0,
      "aria-valuemax": 100,
      "aria-valuenow": pct,
      "aria-valuetext": has ? undefined : "Not reported",
      title: label,
      className: "tp-wring",
      "data-tone": tone ?? widgetTone(has ? pct : null),
    },
    h(
      "span",
      { className: "tp-wring-dial", style: { width: size, height: size }, "aria-hidden": true },
      h(
        "svg",
        { viewBox: "0 0 36 36", focusable: false },
        h("circle", { className: "tp-wring-track", cx: 18, cy: 18, r: RING_R }),
        h("circle", {
          className: "tp-wring-arc",
          cx: 18,
          cy: 18,
          r: RING_R,
          strokeDasharray: RING_LEN,
          strokeDashoffset: RING_LEN * (1 - pct / 100),
        }),
      ),
      h("span", { className: "tp-wring-num" }, has ? String(pct) : "–"),
    ),
    caption ? h("span", { className: "tp-wring-caption", "aria-hidden": true }, caption) : null,
  );
}

/** A row of rings sharing the width evenly. */
export function WidgetRings({ children }: { children?: ReactNode }): ReactElement {
  return h("div", { className: "tp-wrings" }, children);
}

export interface WidgetStatProps {
  /** What the person sees: a number with its unit, "8m", "4.1 GB". */
  value: string;
  /** The whole meaning, for screen readers and the tooltip. */
  label: string;
  icon?: ReactNode;
  tone?: WidgetTone;
}

/** A glyph and a short mono number, such as a burn indicator or a size. */
export function WidgetStat({ value, label, icon, tone }: WidgetStatProps): ReactElement {
  return h(
    "span",
    { role: "img", "aria-label": label, title: label, className: "tp-wstat", "data-tone": tone },
    icon ? h("span", { className: "tp-wicon-glyph", "aria-hidden": true }, icon) : null,
    h("span", { "aria-hidden": true }, value),
  );
}

/** An icon in place of a label, with the label on hover and for screen readers. */
export function WidgetIcon({
  label,
  children,
  tone,
}: {
  label: string;
  children?: ReactNode;
  tone?: WidgetTone;
}): ReactElement {
  return h(
    "span",
    { role: "img", "aria-label": label, title: label, className: "tp-wicon", "data-tone": tone },
    children,
  );
}

/** One short word for a state that matters (Paused, Limited, Error), with its glyph and tone, never colour alone. */
export function WidgetBadge({
  children,
  tone,
  icon,
  title,
}: {
  children?: ReactNode;
  tone?: WidgetTone;
  icon?: ReactNode;
  /** The longer story on hover: "Checking again after 21:00". */
  title?: string;
}): ReactElement {
  return h(
    "span",
    { className: "tp-wbadge", "data-tone": tone, title },
    icon ? h("span", { className: "tp-wicon-glyph", "aria-hidden": true }, icon) : null,
    children,
  );
}

/** One line of a widget: an account, a harness or a model, with its parts in a row and no wrapping. */
export function WidgetRow({
  children,
  as = "div",
  title,
  current,
}: {
  children?: ReactNode;
  as?: "div" | "li";
  title?: string;
  /** Marks the row in use (`aria-current`), such as the active account. */
  current?: boolean;
}): ReactElement {
  return h(as, { className: "tp-wrow", title, "aria-current": current ? "true" : undefined }, children);
}

/** Initials in a circle, for an account or a person without a photo. */
export function WidgetAvatar({
  name,
  label,
  active,
}: {
  /** What the initials come from. */
  name: string;
  /** The whole name and email on hover and for screen readers. */
  label: string;
  /** A small dot marks the one in use. */
  active?: boolean;
}): ReactElement {
  const words = name
    .replace(/@.*$/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  const initials =
    (words.length > 1 ? `${words[0]?.[0] ?? ""}${words[1]?.[0] ?? ""}` : (words[0]?.[0] ?? "")) || "?";
  return h(
    "span",
    {
      role: "img",
      "aria-label": label,
      title: label,
      className: "tp-wavatar",
      "data-active": active || undefined,
    },
    h("span", { "aria-hidden": true }, initials.toUpperCase()),
  );
}

/** A trend in a thin line, newest on the right, scaled to `max` (100 by default). */
export function WidgetSparkline({
  values,
  label,
  tone,
  max = 100,
}: {
  values: readonly number[];
  label: string;
  tone?: WidgetTone;
  max?: number;
}): ReactElement {
  const points = values.filter(known);
  const span = Math.max(1, points.length - 1);
  const line = points
    .map(
      (v, i) =>
        `${((i / span) * 100).toFixed(2)},${(30 - (Math.max(0, Math.min(max, v)) / max) * 28 - 1).toFixed(2)}`,
    )
    .join(" ");
  return h(
    "svg",
    {
      role: "img",
      "aria-label": label,
      className: "tp-wspark",
      "data-tone": tone,
      viewBox: "0 0 100 30",
      preserveAspectRatio: "none",
      focusable: false,
    },
    h("title", null, label),
    points.length > 1 ? h("polyline", { points: line, vectorEffect: "non-scaling-stroke" }) : null,
  );
}

/** "now", "2m", "3h" or "4d": how old a reading is, for the quiet updated indicator. */
export function compactAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function spokenAge(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/**
 * The one quiet "updated" indicator: a clock and "2m", the exact time on hover. Out of date, the clock becomes a
 * warning sign, so the state shows in shape and not only colour. Pass `now` from a ticking clock to keep it current.
 */
export function WidgetAge({
  at,
  now = Date.now(),
  outOfDate = false,
}: {
  at: string | number | Date;
  now?: number;
  outOfDate?: boolean;
}): ReactElement | null {
  const time = at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(at);
  if (!Number.isFinite(time)) return null;
  const age = now - time;
  const exact = new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
  const label = `Updated ${spokenAge(age)}${outOfDate ? ", out of date" : ""}`;
  return h(
    "time",
    {
      dateTime: new Date(time).toISOString(),
      title: `${outOfDate ? "Out of date. " : ""}Fetched ${exact}`,
      "aria-label": label,
      className: "tp-wage",
      "data-tone": outOfDate ? "warning" : undefined,
    },
    h(
      "span",
      { className: "tp-wicon-glyph", "aria-hidden": true },
      outOfDate ? h(WarningGlyph) : h(ClockGlyph),
    ),
    h("span", { "aria-hidden": true }, compactAge(age)),
  );
}
