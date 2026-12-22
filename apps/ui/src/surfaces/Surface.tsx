import { ArrowDownTrayIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import {
  eachUnit,
  INPUT_UNIT_TYPES,
  INTERACTIVE_WIDGET_TYPES,
  type Surface as SurfaceDocument,
  type SurfaceLayout,
  type Unit,
  unitProps,
  validateSurface,
} from "@turnpanel/ui-schema";
import { Dialog, Tabs } from "radix-ui";
import { type CSSProperties, useMemo, useState } from "react";
import { Button, floatLayer } from "../design/button";
import { Lightbox } from "../design/Lightbox";
import { Tip } from "../design/tip";
import { CodeBlock } from "../jobs/markdown";
import { ChartUnit, Sparkline } from "./Charts";
import {
  FormProvider,
  type FormState,
  type FormValue,
  type SurfaceHost,
  SurfaceProvider,
  type SurfaceState,
  useSurface,
} from "./context";
import { missingRequired } from "./form";
import { SurfaceIcon } from "./icons";
import {
  ButtonUnit,
  ChoiceUnit,
  ConfirmUnit,
  InputUnit,
  SelectUnit,
  SliderUnit,
  TextareaUnit,
  ToggleUnit,
  TrustedUnit,
} from "./inputs";
import { MapUnit } from "./MapUnit";
import { SurfacePane } from "./SurfacePane";
import {
  BoardUnit,
  CalendarUnit,
  CompareUnit,
  DiffUnit,
  PollUnit,
  SimulatorUnit,
  TableUnit,
  WeatherUnit,
} from "./Widgets";

export type { SurfaceHost } from "./context";

type Props = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const GAP: Record<string, string> = {
  xs: "[--surface-gap:calc(var(--spacing)*1)]",
  sm: "[--surface-gap:calc(var(--spacing)*2)]",
  md: "[--surface-gap:calc(var(--spacing)*4)]",
  lg: "[--surface-gap:calc(var(--spacing)*6)]",
};
const JUSTIFY: Record<string, string> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  between: "justify-between",
};
/**
 * Grid tracks for a `columns` unit: one track per child actually rendered, so the children always
 * share the full width. `wide-start` and `wide-end` give the first or last child twice the share.
 */
export function columnTracks(count: number, ratio: string): string {
  const n = Math.max(1, Math.floor(count));
  const tracks = Array.from({ length: n }, () => "minmax(0, 1fr)");
  if (n > 1 && ratio === "wide-start") tracks[0] = "minmax(0, 2fr)";
  if (n > 1 && ratio === "wide-end") tracks[n - 1] = "minmax(0, 2fr)";
  return tracks.join(" ");
}

/**
 * A `grid` unit lays its children out in flex lines of at most `columns` (and never more than it has
 * children), dropping to fewer when the width can't hold 12rem per track. Every line, including a
 * shorter last one, grows to fill the width. The 1px slack keeps rounding from wrapping a full line early.
 */
export function gridColumnCount(columns: number, count: number): number {
  return Math.max(1, Math.min(Math.floor(columns) || 2, count));
}
const GRID_TRACK_BASIS =
  "min(100%, max(12rem, calc((100% - (var(--cols) - 1) * var(--surface-gap)) / var(--cols) - 1px)))";
const ALIGN: Record<string, string> = { start: "items-start", center: "items-center", end: "items-end" };
const WIDE_ROW_ALIGN: Record<string, string> = {
  start: "@[28rem]/surface-row:items-start",
  center: "@[28rem]/surface-row:items-center",
  end: "@[28rem]/surface-row:items-end",
};
const tint = (hue: string) => `bg-[color-mix(in_oklab,var(--color-${hue})_14%,var(--color-sheet))]`;
const TONE: Record<string, string> = {
  neutral: "bg-well text-ink-muted",
  info: `${tint("sky")} text-ink`,
  success: `${tint("accent")} text-accent-deep`,
  warning: `${tint("warning")} text-warning-ink`,
  danger: `${tint("error")} text-error-ink`,
  accent: `${tint("splash")} text-splash-ink`,
};
const tone = (t: unknown) => TONE[str(t)] ?? TONE.neutral;

export interface SurfaceProps {
  surface: SurfaceDocument;
  host: SurfaceHost;
  /** Wrap the surface in TurnPanel's default Generative UI container pane (true for ui.show, false for inline tags). */
  framed?: boolean;
  /** Title displayed in the default container pane header. */
  title?: string | undefined;
  /** Optional surface id shown in the container pane footer. */
  surfaceId?: string | undefined;
  /** Optional external layout override (e.g. Director Canvas toolbar switching tiled vs single). */
  layout?: SurfaceLayout | undefined;
  /** The job is archived, so inputs are off and the surface shows its final state. */
  archived?: boolean;
  /** Who answered, when someone already did; the first answer wins. */
  answeredBy?: string | null;
}

function hasMultiplePanes(root: Unit): boolean {
  const kids = root.children ?? [];
  if (kids.length < 2) return false;
  if (root.type === "stack" || root.type === "column" || root.type === "grid") {
    return kids.some((c) => c.type === "pane") || kids.length >= 2;
  }
  return false;
}

function defaultLayoutOf(surface: SurfaceDocument): SurfaceLayout {
  if (surface.layout) return surface.layout;
  const kids = surface.root.children ?? [];
  if (kids.filter((c) => c.type === "pane").length >= 2) return "tiled";
  return "single";
}

/**
 * Draws a surface (surfaces.md) in the workspace's design language. The document says what; this decides how, so
 * there is no colour or CSS to set. It validates first and says plainly when a document can't be shown, and it
 * reports only declared outcomes to the host.
 */
export function Surface({
  surface,
  host,
  framed = false,
  title,
  surfaceId,
  layout: layoutProp,
  archived = false,
  answeredBy = null,
}: SurfaceProps) {
  const checked = useMemo(() => validateSurface(surface), [surface]);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const initialLayout: SurfaceLayout = checked.ok ? defaultLayoutOf(checked.surface) : "single";
  const [layoutOverride, setLayoutOverride] = useState<SurfaceLayout | null>(null);
  const layout: SurfaceLayout = layoutProp ?? layoutOverride ?? initialLayout;

  const state = useMemo<SurfaceState | null>(() => {
    if (!checked.ok) return null;
    return {
      surface: checked.surface,
      host,
      layout,
      disabled: archived || answeredBy !== null,
      pending,
      send: (outcome) => {
        setFailure(null);
        setPending(true);
        Promise.resolve(host.onOutcome(outcome))
          .catch((e: unknown) =>
            setFailure(e instanceof Error ? e.message : "That didn't go through. Try again."),
          )
          .finally(() => setPending(false));
      },
    };
  }, [checked, host, layout, archived, answeredBy, pending]);

  const form = useRootForm();

  if (!checked.ok || !state) {
    const first = checked.ok ? undefined : checked.issues[0];
    return (
      <div role="alert" className="rounded-md bg-well p-4 text-ui text-error-ink">
        This surface can't be shown{first ? `: ${first.message}` : "."}
      </div>
    );
  }

  // A button that opens a link, a file, a page or an action sends nothing, so it needs no status line under it.
  const interactive = [...eachUnit(state.surface.root)].some(
    (u) =>
      (INPUT_UNIT_TYPES.includes(u.type) && !(u.type === "button" && u.action === undefined)) ||
      (INTERACTIVE_WIDGET_TYPES.includes(u.type) && typeof u.action === "string"),
  );
  const status = failure
    ? failure
    : answeredBy
      ? `Answered by ${answeredBy}`
      : archived && interactive
        ? "This job is archived, so this is its final state."
        : pending
          ? "Sending"
          : "";

  const canSwitchLayout = framed && hasMultiplePanes(state.surface.root);
  const rootUnit = <UnitView unit={state.surface.root} isRoot={framed} />;

  return (
    <SurfaceProvider value={state}>
      <FormProvider value={form}>
        {framed ? (
          <div data-surface className="w-full min-w-0 wrap-anywhere text-body text-ink">
            <SurfacePane
              title={title}
              surfaceId={surfaceId}
              surface={state.surface}
              layout={layout}
              canSwitchLayout={canSwitchLayout}
              onLayoutChange={setLayoutOverride}
              status={status}
              isError={Boolean(failure)}
              interactive={interactive}
            >
              {rootUnit}
            </SurfacePane>
          </div>
        ) : (
          <div data-surface className="flex w-full min-w-0 flex-col gap-2 wrap-anywhere text-body text-ink">
            {rootUnit}
            {/* A reserved line, so a status appearing never moves what the person is looking at. */}
            {interactive ? (
              <p
                role={failure ? "alert" : "status"}
                className={`h-5 text-micro ${failure ? "text-error-ink" : "text-ink-subtle"}`}
              >
                {status}
              </p>
            ) : null}
          </div>
        )}
      </FormProvider>
    </SurfaceProvider>
  );
}

function useRootForm(): FormState {
  const [values, setValues] = useState<Record<string, FormValue>>({});
  return useMemo(
    () => ({ values, set: (n, v) => setValues((p) => ({ ...p, [n]: v })), missing: [] }),
    [values],
  );
}

export function UnitView({ unit, isRoot = false }: { unit: Unit; isRoot?: boolean }) {
  const { surface } = useSurface();
  let props: Props;
  try {
    props = unitProps(unit, surface);
  } catch {
    return <p className="text-ui text-error-ink">A {unit.type} couldn't be drawn.</p>;
  }
  return <Dispatch unit={unit} props={props} isRoot={isRoot} />;
}

function Kids({ unit }: { unit: Unit }) {
  return (
    <>
      {(unit.children ?? []).map((child, i) => (
        // Units have no stable key unless they carry an id; position is stable within one surface.
        <UnitView key={child.id ?? `${child.type}-${i}`} unit={child} />
      ))}
    </>
  );
}

const WIDE_CHART_VARIANTS = new Set([
  "area",
  "line",
  "bar-grouped",
  "bar-stacked",
  "scatter",
  "heatmap",
  "range",
]);

function minSpanForUnit(unit: Unit): number {
  if (unit.type === "pane") {
    return (unit.children ?? []).reduce((m, c) => Math.max(m, minSpanForUnit(c)), 3);
  }
  if (unit.type === "chart") {
    const v = typeof unit.variant === "string" ? unit.variant : "bar";
    return WIDE_CHART_VARIANTS.has(v) ? 6 : 4;
  }
  if (
    unit.type === "table" ||
    unit.type === "map" ||
    unit.type === "compare" ||
    unit.type === "board" ||
    unit.type === "calendar" ||
    unit.type === "simulator" ||
    unit.type === "diff"
  ) {
    return 6;
  }
  return 3;
}

function defaultSpanFor(child: Unit): number {
  if (child.type === "pane") {
    const requested = typeof child.span === "number" ? child.span : 12;
    return Math.max(minSpanForUnit(child), Math.min(12, Math.round(requested)));
  }
  if (child.type === "metric") return 4;
  if (child.type === "poll" || child.type === "timeline") return 6;
  return 12;
}

/**
 * Packs requested pane spans into 12-column rows (and 2-column medium rows) and stretches
 * any under-filled or orphaned row to 12 columns so charts and panes always fill the viewport width.
 */
export function balancePaneSpans(requested: readonly number[]): { wide: number[]; medium: number[] } {
  const pack = (spans: readonly number[]): number[] => {
    const out = new Array<number>(spans.length).fill(12);
    let i = 0;
    while (i < spans.length) {
      const rowIndices: number[] = [];
      let sum = 0;
      while (i < spans.length) {
        const s = Math.max(3, Math.min(12, Math.round(spans[i] ?? 12)));
        if (rowIndices.length > 0 && sum + s > 12) break;
        rowIndices.push(i);
        sum += s;
        i += 1;
        if (sum >= 12) break;
      }
      if (rowIndices.length === 1) {
        const only = rowIndices[0];
        if (only !== undefined) out[only] = 12;
      } else if (sum < 12) {
        let remaining = 12 - sum;
        const expanded = rowIndices.map((idx) => Math.max(3, Math.min(12, Math.round(spans[idx] ?? 12))));
        const order = expanded
          .map((val, pos) => ({ val, pos }))
          .sort((a, b) => b.val - a.val || a.pos - b.pos);
        let cursor = 0;
        while (remaining > 0 && order.length > 0) {
          const slot = order[cursor % order.length];
          if (slot) expanded[slot.pos] = (expanded[slot.pos] ?? 6) + 1;
          remaining -= 1;
          cursor += 1;
        }
        rowIndices.forEach((idx, pos) => {
          out[idx] = expanded[pos] ?? 12;
        });
      } else {
        for (const idx of rowIndices) {
          out[idx] = Math.max(3, Math.min(12, Math.round(spans[idx] ?? 12)));
        }
      }
    }
    return out;
  };

  const wide = pack(requested);
  const medium = pack(requested.map((s) => (s >= 7 ? 12 : 6)));
  return { wide, medium };
}

function PaneShell({
  unit,
  props,
  span,
  spanMd,
}: {
  unit: Unit;
  props: Props;
  span: number;
  spanMd: number;
}) {
  return (
    <section data-pane data-span={span} data-span-md={spanMd} className="tp-surface-tile min-w-0">
      {props.title || props.badge || props.icon ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {props.icon ? (
              <SurfaceIcon name={str(props.icon)} className="size-4 shrink-0 text-splash-ink" />
            ) : null}
            <div className="min-w-0">
              {props.title ? (
                <h4 className="font-display text-ui font-semibold text-ink">{str(props.title)}</h4>
              ) : null}
              {props.subtitle ? <p className="text-micro text-ink-subtle">{str(props.subtitle)}</p> : null}
            </div>
          </div>
          {props.badge ? (
            <span
              className={`inline-block min-h-6 max-w-full rounded-full px-2.5 py-1 text-micro font-medium ${tone(props.badgeTone)}`}
            >
              {str(props.badge)}
            </span>
          ) : null}
        </div>
      ) : null}
      <Kids unit={unit} />
    </section>
  );
}

function Dispatch({ unit, props, isRoot }: { unit: Unit; props: Props; isRoot: boolean }) {
  const { surface } = useSurface();
  switch (unit.type) {
    case "pane": {
      const span = isRoot ? 12 : defaultSpanFor(unit);
      return <PaneShell unit={unit} props={props} span={span} spanMd={span >= 7 ? 12 : 6} />;
    }
    case "stack":
    case "column": {
      const children = unit.children ?? [];
      const hasPaneKids = children.some((c) => c.type === "pane");
      if (hasPaneKids || (isRoot && children.length >= 2)) {
        const balanced = balancePaneSpans(children.map((c) => defaultSpanFor(c)));
        return (
          <div className="tp-surface-pane-group min-w-0">
            {children.map((child, i) => {
              const span = balanced.wide[i] ?? 12;
              const spanMd = balanced.medium[i] ?? 12;
              if (child.type === "pane") {
                let childProps: Props = {};
                try {
                  childProps = unitProps(child, surface);
                } catch {
                  return (
                    <p key={child.id ?? `pane-${i}`} className="text-ui text-error-ink">
                      A pane couldn't be drawn.
                    </p>
                  );
                }
                return (
                  <PaneShell
                    key={child.id ?? `${child.type}-${i}`}
                    unit={child}
                    props={childProps}
                    span={span}
                    spanMd={spanMd}
                  />
                );
              }
              return (
                <div
                  key={child.id ?? `${child.type}-${i}`}
                  data-span={span}
                  data-span-md={spanMd}
                  className="tp-surface-tile min-w-0"
                >
                  <UnitView unit={child} />
                </div>
              );
            })}
          </div>
        );
      }
      return (
        <div
          className={`flex w-full min-w-0 flex-col gap-(--surface-gap) [&>*]:max-w-full ${GAP[str(props.gap) || "md"]} ${ALIGN[str(props.align)] ?? ""}`}
        >
          <Kids unit={unit} />
        </div>
      );
    }
    case "columns":
      return (
        <div className="@container/surface-columns w-full min-w-0">
          <div
            className={`grid min-w-0 grid-cols-1 gap-(--surface-gap) @[36rem]/surface-columns:grid-cols-(--surface-columns) [&>*]:min-w-0 ${GAP[str(props.gap) || "md"]}`}
            style={
              {
                "--surface-columns": columnTracks((unit.children ?? []).length, str(props.ratio) || "equal"),
              } as CSSProperties
            }
          >
            <Kids unit={unit} />
          </div>
        </div>
      );
    case "row": {
      const row = (
        <div
          className={`flex w-full min-w-0 flex-wrap gap-(--surface-gap) [&>*]:min-w-0 [&>*]:max-w-full [&>figure]:flex-1 [&>figure]:basis-72 ${GAP[str(props.gap) || "sm"]} ${JUSTIFY[str(props.justify)] ?? ""} ${props.stackOnNarrow ? "flex-col items-stretch @[28rem]/surface-row:flex-row" : ""} ${(props.stackOnNarrow ? WIDE_ROW_ALIGN : ALIGN)[str(props.align) || "center"]}`}
        >
          <Kids unit={unit} />
        </div>
      );
      return props.stackOnNarrow ? <div className="@container/surface-row w-full min-w-0">{row}</div> : row;
    }
    case "grid": {
      const cols = gridColumnCount(Number(props.columns), (unit.children ?? []).length);
      return (
        <div
          data-grid-cols={cols}
          className={`flex w-full min-w-0 flex-wrap gap-(--surface-gap) [&>*]:min-w-0 [&>*]:max-w-full [&>*]:grow [&>*]:basis-(--surface-grid) ${GAP[str(props.gap) || "md"]}`}
          style={{ "--surface-grid": GRID_TRACK_BASIS, "--cols": cols } as CSSProperties}
        >
          <Kids unit={unit} />
        </div>
      );
    }
    case "section":
      return (
        <section className="flex flex-col gap-3">
          {props.title ? <h3 className="font-display text-body font-semibold">{str(props.title)}</h3> : null}
          <Kids unit={unit} />
        </section>
      );
    case "card":
      return (
        <div className="flex flex-col gap-3 rounded-md border border-line bg-well p-4">
          {props.title ? <h3 className="font-display text-body font-semibold">{str(props.title)}</h3> : null}
          <Kids unit={unit} />
        </div>
      );
    case "divider":
      return <hr className="border-0 border-t border-line" />;
    case "tabs":
      return <TabsUnit unit={unit} props={props} />;
    case "dialog":
      return <DialogUnit unit={unit} props={props} />;
    case "disclosure":
      return (
        <details className="group rounded-md bg-well">
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 text-ui font-medium hover:bg-wash focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-splash [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 group-open:rotate-90" />
            <span className="min-w-0 wrap-anywhere">{str(props.label)}</span>
          </summary>
          <div className="flex flex-col gap-3 px-3 pt-1 pb-3">
            <Kids unit={unit} />
          </div>
        </details>
      );
    case "heading": {
      const level = Number(props.level) || 2;
      const cls = [
        "font-display text-h3 font-semibold",
        "font-display text-h3 font-semibold",
        "font-display text-body font-semibold",
      ][level - 1];
      const Tag = `h${level + 1}` as "h2" | "h3" | "h4";
      return <Tag className={cls}>{str(props.text)}</Tag>;
    }
    case "text":
      return (
        <p className={`max-w-[72ch] whitespace-pre-wrap ${props.tone === "muted" ? "text-ink-muted" : ""}`}>
          {str(props.text)}
        </p>
      );
    case "code":
      return <CodeBlock code={str(props.code)} language={str(props.language)} streaming={false} />;
    case "diff":
      return <DiffUnit props={props} />;
    case "quote":
      return (
        <figure className="max-w-[72ch] space-y-2 rounded-md bg-well px-4 py-3">
          <blockquote className="whitespace-pre-wrap break-words">{str(props.text)}</blockquote>
          {props.href || props.source ? (
            <figcaption className="text-ui text-ink-muted">
              {props.href ? (
                <LinkUnit props={{ href: props.href, text: str(props.source) || "Source" }} />
              ) : (
                str(props.source)
              )}
            </figcaption>
          ) : null}
        </figure>
      );
    case "timeline":
      return <TimelineUnit props={props} />;
    case "icon":
      return (
        <span className={`inline-flex size-8 items-center justify-center rounded-sm ${tone(props.tone)}`}>
          <SurfaceIcon name={props.name as never} label={str(props.label) || undefined} />
        </span>
      );
    case "link":
      return <LinkUnit props={props} />;
    case "badge":
      return (
        <span
          className={`inline-block min-h-6 w-fit max-w-full rounded-full px-3 py-1 text-micro font-medium ${tone(props.tone)}`}
        >
          {str(props.text)}
        </span>
      );
    case "metric":
      return <MetricUnit props={props} />;
    case "list":
      return <ListUnit props={props} />;
    case "table":
      return <TableUnit props={props} />;
    case "chart":
      return <ChartUnit props={props} />;
    case "map":
      return <MapUnit props={props} />;
    case "compare":
      return <CompareUnit props={props} />;
    case "board":
      return <BoardUnit props={props} />;
    case "calendar":
      return <CalendarUnit props={props} />;
    case "simulator":
      return <SimulatorUnit props={props} />;
    case "weather":
      return <WeatherUnit props={props} />;
    case "poll":
      return <PollUnit props={props} />;
    case "fields":
      return <FieldsUnit unit={unit} props={props} />;
    case "tooltip":
      return (
        <Tip label={str(props.text)} side="top">
          <div className="inline-flex">
            <Kids unit={unit} />
          </div>
        </Tip>
      );
    case "banner":
      return (
        <div role="note" className={`rounded-md px-4 py-3 text-ui ${tone(props.tone ?? "info")}`}>
          {props.title ? <p className="font-semibold">{str(props.title)}</p> : null}
          <p>{str(props.text)}</p>
        </div>
      );
    case "image":
      return <MediaUnit kind="image" props={props} />;
    case "video":
      return <MediaUnit kind="video" props={props} />;
    case "app":
      return <AppUnit props={props} />;
    case "progress":
      return <ProgressUnit props={props} />;
    case "spinner":
      return (
        <div role="status" className="flex items-center gap-2 text-ui text-ink-muted">
          <span aria-hidden="true" className="working-ring size-2 rounded-full bg-accent" />
          {str(props.label)}
        </div>
      );
    case "skeleton":
      return (
        <div aria-hidden="true" className="flex flex-col gap-2">
          {Array.from({ length: Number(props.lines) || 3 }, (_, i) => (
            <div
              key={`line-${i}`}
              className="skeleton h-4 w-full"
              style={{ width: `${100 - (i % 3) * 12}%` }}
            />
          ))}
        </div>
      );
    case "empty":
      return (
        <div className="flex flex-col items-center gap-1 rounded-md bg-well px-4 py-6 text-center">
          <p className="font-medium">{str(props.title)}</p>
          {props.detail ? <p className="text-ui text-ink-muted">{str(props.detail)}</p> : null}
        </div>
      );
    case "error":
      return (
        <div role="alert" className={`rounded-md px-4 py-3 text-ui ${TONE.danger}`}>
          <p className="font-semibold">{str(props.title)}</p>
          {props.detail ? <p>{str(props.detail)}</p> : null}
        </div>
      );
    case "retry":
      return <RetryUnit props={props} />;
    case "button":
      return <ButtonUnit unit={unit} props={props} />;
    case "confirm":
      return <ConfirmUnit unit={unit} props={props} />;
    case "input":
      return <InputUnit props={props} />;
    case "textarea":
      return <TextareaUnit props={props} />;
    case "select":
      return <SelectUnit props={props} />;
    case "choice":
      return <ChoiceUnit props={props} />;
    case "toggle":
      return <ToggleUnit props={props} />;
    case "slider":
      return <SliderUnit props={props} />;
    case "secret":
    case "connect":
    case "approve":
    case "setting":
      return <TrustedUnit unit={unit} props={props} />;
  }
}

function TabsUnit({ unit, props }: { unit: Unit; props: Props }) {
  const { surface } = useSurface();
  const sections = (unit.children ?? []).map((c, i) => ({
    unit: c,
    id: c.id ?? `tab-${i}`,
    title: str(unitProps(c, surface).title) || `Tab ${i + 1}`,
  }));
  const first = sections.find((s) => s.id === props.selected)?.id ?? sections[0]?.id;
  return (
    <Tabs.Root defaultValue={first} className="flex min-w-0 flex-col gap-3">
      <Tabs.List className="flex gap-1 overflow-x-auto">
        {sections.map((s) => (
          <Tabs.Trigger
            key={s.id}
            value={s.id}
            className="min-h-9 max-w-full shrink-0 rounded-sm px-3 py-1 wrap-anywhere text-ui font-medium text-ink-muted hover:bg-wash data-[state=active]:bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] data-[state=active]:text-splash-ink"
          >
            {s.title}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {sections.map((s) => (
        <Tabs.Content key={s.id} value={s.id} className="flex flex-col gap-3">
          <Kids unit={s.unit} />
        </Tabs.Content>
      ))}
    </Tabs.Root>
  );
}

function DialogUnit({ unit, props }: { unit: Unit; props: Props }) {
  const state = useSurface();
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <Button>{str(props.trigger)}</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          aria-describedby={undefined}
          className={`${floatLayer} pop-in fixed top-1/2 left-1/2 z-50 flex max-h-[85vh] w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-auto rounded-lg p-6`}
        >
          <Dialog.Title className="font-display text-h3 font-semibold">{str(props.title)}</Dialog.Title>
          {/* The portal leaves the surface's tree, so its context is handed over again. */}
          <SurfaceProvider value={state}>
            <Kids unit={unit} />
          </SurfaceProvider>
          <Dialog.Close asChild>
            <Button variant="ghost" className="self-end">
              Close
            </Button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function LinkUnit({ props }: { props: Props }) {
  const { host } = useSurface();
  const cls = "text-left text-body text-rail-active underline underline-offset-2 hover:brightness-90";
  if (typeof props.href === "string") {
    return (
      <a href={props.href} target="_blank" rel="noopener noreferrer" className={cls}>
        {str(props.text)}
      </a>
    );
  }
  return (
    <button
      type="button"
      className={cls}
      onClick={() => {
        if (typeof props.route === "string") host.navigate?.(props.route);
        else if (typeof props.path === "string") host.openPath?.(props.path);
      }}
    >
      {str(props.text)}
    </button>
  );
}

function ListUnit({ props }: { props: Props }) {
  const items = (props.items as { title: string; detail?: string; icon?: string; badge?: string }[]) ?? [];
  if (items.length === 0)
    return <p className="text-ui text-ink-muted">{str(props.empty) || "Nothing here yet."}</p>;
  return (
    <ul className="flex flex-col divide-y divide-line/60">
      {items.map((it, i) => (
        <li
          key={`${it.title}-${i}`}
          className="flex min-h-10 items-center gap-2.5 py-2 first:pt-0.5 last:pb-0.5"
        >
          {it.icon ? (
            <SurfaceIcon name={it.icon as never} className="size-4.5 shrink-0 text-ink-muted" />
          ) : null}
          <span className="min-w-0 flex-1">
            <span className="block text-ui font-medium text-ink">{it.title}</span>
            {it.detail ? <span className="line-clamp-2 text-micro text-ink-subtle">{it.detail}</span> : null}
          </span>
          {it.badge ? (
            <span className="max-w-[50%] rounded-full bg-well px-2 py-0.5 text-micro text-ink-muted">
              {it.badge}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

const MILESTONE_STATUS = {
  planned: { label: "Planned", tone: "neutral", dot: "bg-ink-subtle" },
  in_progress: {
    label: "In progress",
    tone: "info",
    dot: "bg-sky shadow-[0_0_0_4px_color-mix(in_oklab,var(--color-sky)_22%,transparent)]",
  },
  done: { label: "Done", tone: "success", dot: "bg-accent" },
  blocked: { label: "Blocked", tone: "warning", dot: "bg-warning" },
} as const;

function MetricUnit({ props }: { props: Props }) {
  const sparkline = props.sparkline as number[] | undefined;
  const sparklineLabels = props.sparklineLabels as string[] | undefined;
  const [hover, setHover] = useState<{ value: number; label: string } | null>(null);
  const sparkColor =
    props.tone === "success"
      ? "var(--color-accent)"
      : props.tone === "warning"
        ? "var(--color-warning)"
        : props.tone === "danger"
          ? "var(--color-error)"
          : props.tone === "info"
            ? "var(--color-sky)"
            : "var(--color-splash)";
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5 text-micro font-semibold text-ink-subtle">
          {props.icon ? <SurfaceIcon name={str(props.icon)} className="size-3.5 shrink-0" /> : null}
          <span className="min-w-0">{str(props.label)}</span>
        </span>
        {props.change ? (
          <span
            className={`inline-block min-h-5 max-w-full rounded-full px-2 py-0.5 text-micro font-medium ${tone(props.tone)}`}
          >
            {str(props.change)}
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-baseline gap-1.5">
        <span className="min-w-0 font-mono text-h3 font-semibold text-ink tabular-nums">
          {hover ? String(hover.value) : String(props.value)}
        </span>
        {hover ? (
          <span className="font-mono text-micro text-ink-subtle">{hover.label}</span>
        ) : props.unit ? (
          <span className="font-mono text-micro text-ink-muted">{str(props.unit)}</span>
        ) : null}
      </div>
      {sparkline && sparkline.length >= 2 ? (
        <Sparkline values={sparkline} labels={sparklineLabels} color={sparkColor} onHover={setHover} />
      ) : null}
    </div>
  );
}

function TimelineUnit({ props }: { props: Props }) {
  const items = props.items as {
    title: string;
    when?: string;
    detail?: string;
    status?: keyof typeof MILESTONE_STATUS;
  }[];
  return (
    <ol className="min-w-0 max-w-[72ch]">
      {items.map(({ title, when, detail, status }, index) => {
        const meta = status ? MILESTONE_STATUS[status] : undefined;
        return (
          <li key={index} className="group/milestone relative min-w-0 pb-4 pl-7 last:pb-0">
            <span
              aria-hidden="true"
              className="absolute top-3 bottom-0 left-[6px] w-px bg-line group-last/milestone:hidden"
            />
            <span
              aria-hidden="true"
              className={`absolute top-1.5 left-0 size-[13px] rounded-full border-2 border-sheet ${meta?.dot ?? "bg-ink-subtle"}`}
            />
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-ui">
              <span className="min-w-0 font-semibold wrap-anywhere">{title}</span>
              {when ? (
                <span className="min-w-0 font-mono text-micro text-ink-muted wrap-anywhere">{when}</span>
              ) : null}
              {meta ? (
                <span className={`rounded-full px-2 py-0.5 text-micro font-medium ${tone(meta.tone)}`}>
                  {meta.label}
                </span>
              ) : null}
            </div>
            {detail ? (
              <p className="mt-1 whitespace-pre-wrap break-words text-ui text-ink-muted">{detail}</p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function FieldsUnit({ unit, props }: { unit: Unit; props: Props }) {
  const { surface } = useSurface();
  const [values, setValues] = useState<Record<string, FormValue>>({});
  const missing = useMemo(() => missingRequired(unit, surface, values), [unit, surface, values]);
  const form = useMemo<FormState>(
    () => ({ values, set: (n, v) => setValues((p) => ({ ...p, [n]: v })), missing }),
    [values, missing],
  );
  const items = (props.items as { label: string; value: string; mono?: boolean }[]) ?? [];
  return (
    <FormProvider value={form}>
      <div className="flex flex-col gap-3">
        {items.length > 0 ? (
          <dl className="grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-6 gap-y-2 text-ui">
            {items.map((it, i) => (
              <div key={`${it.label}-${i}`} className="contents">
                <dt className="text-ink-subtle">{it.label}</dt>
                <dd className={it.mono ? "font-mono" : ""}>{it.value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <Kids unit={unit} />
      </div>
    </FormProvider>
  );
}

/** v1's preview box for an image a job points at (px): fitted inside, never enlarged. */
const IMAGE_BOX = { w: 320, h: 144 };
/** v1's widest inline video (px); the frame is 16:9 before and after it loads, so nothing moves. */
const VIDEO_MAX_W = 480;

const fitBox = (w: number, h: number) => {
  if (w <= 0 || h <= 0) return { w: IMAGE_BOX.h, h: IMAGE_BOX.h };
  const scale = Math.min(IMAGE_BOX.w / w, IMAGE_BOX.h / h, 1);
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
};

const baseName = (path: string) => path.split("/").pop() || path;

/** A file that can't be shown (gone, unsupported, too big): one chip that downloads it, as in v1. */
function DownloadChip({ href, label, title }: { href: string; label: string; title: string }) {
  return (
    <a
      href={href}
      download={label}
      title={title}
      className="inline-flex h-9 items-center gap-2 self-start rounded-sm bg-splash/10 px-3 text-ui font-medium text-splash-ink transition-[background-color,transform] duration-100 hover:bg-splash/15 active:scale-[.97]"
    >
      <ArrowDownTrayIcon aria-hidden="true" className="size-3.5" />
      {label}
    </a>
  );
}

/**
 * An image or video in the space that a job shows (`<image path>`, `<video path>`), as v1's chat drew them: a
 * picture fitted into a small card with its name under it, which opens full size with Download; a video in a 16:9
 * frame with controls. Either falls back to a download chip when it can't be shown.
 */
function MediaUnit({ kind, props }: { kind: "image" | "video"; props: Props }) {
  const { host } = useSurface();
  const path = str(props.path);
  const src = host.fileUrl?.(path);
  // v1 named the card by the tag's label, else the file's own name.
  const label = str(props.caption) || baseName(path);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  if (!src)
    return (
      <p className="text-ui text-ink-muted">
        {kind === "image" ? "Image" : "Video"}: {path}
      </p>
    );
  const downloadHref = host.fileUrl?.(path, { download: true }) ?? src;
  if (failed) return <DownloadChip href={downloadHref} label={label} title={path} />;
  if (kind === "video")
    return (
      <figure className="flex w-full flex-col gap-1" style={{ maxWidth: VIDEO_MAX_W }}>
        {/* biome-ignore lint/a11y/useMediaCaption: user files carry no caption track; the name below stands in */}
        <video
          src={src}
          controls
          preload="metadata"
          onError={() => setFailed(true)}
          className="aspect-video w-full rounded-sm bg-well"
        />
        <figcaption className="truncate font-mono text-micro text-ink-muted" title={path}>
          {label}
        </figcaption>
      </figure>
    );
  return (
    <>
      <button
        type="button"
        onClick={() => box && setOpen(true)}
        disabled={!box}
        title={path}
        aria-label={`Open full-size preview of ${label}`}
        style={{ width: box?.w ?? IMAGE_BOX.h }}
        className="inline-block cursor-zoom-in self-start overflow-hidden rounded-sm bg-well p-0 text-left align-top transition-opacity duration-100 hover:opacity-90 focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-default"
      >
        <img
          src={src}
          alt={str(props.alt) || label}
          onLoad={(e) => setBox(fitBox(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight))}
          onError={() => setFailed(true)}
          className="block"
          style={
            box ? { width: box.w, height: box.h } : { width: IMAGE_BOX.h, height: IMAGE_BOX.h, opacity: 0 }
          }
        />
        <span className="block min-w-0 truncate px-3 py-1 font-mono text-micro text-ink-muted">{label}</span>
      </button>
      {open ? (
        <Lightbox
          attachment={{ name: label, path }}
          src={src}
          onClose={() => setOpen(false)}
          onDownload={() => {
            const link = document.createElement("a");
            link.href = downloadHref;
            link.download = baseName(path);
            link.click();
          }}
        />
      ) : null}
    </>
  );
}

function AppUnit({ props }: { props: Props }) {
  const { host } = useSurface();
  const node = host.renderApp?.({
    appId: str(props.appId),
    ...(typeof props.view === "string" ? { view: props.view } : {}),
    ...(props.props ? { props: props.props as Record<string, unknown> } : {}),
  });
  return node ? node : <p className="text-ui text-ink-muted">This app can't be shown here.</p>;
}

function ProgressUnit({ props }: { props: Props }) {
  const value = typeof props.value === "number" ? props.value : undefined;
  return (
    <div className="flex flex-col gap-2">
      <span className="text-ui">{str(props.label)}</span>
      <div
        role="progressbar"
        aria-label={str(props.label)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value === undefined ? undefined : Math.round(value * 100)}
        className="h-2 overflow-hidden rounded-full bg-line"
      >
        {/* Transform, not width: progress never moves layout. */}
        <div
          className={`h-full origin-left rounded-full bg-accent transition-transform duration-[420ms] ease-out ${value === undefined ? "working-ring w-full" : ""}`}
          style={value === undefined ? undefined : { transform: `scaleX(${value})`, width: "100%" }}
        />
      </div>
    </div>
  );
}

function RetryUnit({ props }: { props: Props }) {
  const s = useSurface();
  return (
    <Button
      disabled={s.disabled || s.pending}
      onClick={() => s.send({ kind: "action", action: str(props.action) })}
    >
      {str(props.label) || "Try again"}
    </Button>
  );
}
