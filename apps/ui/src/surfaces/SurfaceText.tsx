import type { SurfaceTextProps } from "@turnpanel/ui-schema";

type Style = Required<Pick<SurfaceTextProps, "size" | "tone" | "weight">>;
type Variant = NonNullable<SurfaceTextProps["variant"]>;

const presets: Record<Variant, Style> = {
  body: { size: "body", weight: "regular", tone: "default" },
  lead: { size: "h3", weight: "medium", tone: "default" },
  label: { size: "ui", weight: "semibold", tone: "muted" },
  value: { size: "h2", weight: "semibold", tone: "default" },
  caption: { size: "micro", weight: "regular", tone: "subtle" },
  hint: { size: "ui", weight: "regular", tone: "muted" },
};
const sizes = { micro: "text-micro", ui: "text-ui", body: "text-body", h3: "text-h3", h2: "text-h2" };
const weights = { regular: "font-normal", medium: "font-medium", semibold: "font-semibold" };
const tones = {
  default: "text-ink",
  muted: "text-ink-muted",
  subtle: "text-ink-subtle",
  accent: "text-splash-ink",
  success: "text-accent-deep",
  warning: "text-warning-ink",
  danger: "text-error-ink",
};
const alignment = { start: "text-start", center: "text-center", end: "text-end" };

/** Both Canvas and chat receive validated, binding-resolved props from the surface dispatcher. */
export function SurfaceText({ props, level }: { props: Record<string, unknown>; level: number | undefined }) {
  const { text, variant, size, weight, tone, align } = props as SurfaceTextProps;
  const preset = presets[variant ?? "body"];
  const scale = size ?? (level ? (level === 1 ? "h2" : level === 2 ? "h3" : "body") : preset.size);
  const emphasis = weight ?? (level ? "semibold" : preset.weight);
  const display = emphasis !== "regular" && (level || scale === "h2" || scale === "h3");
  const Tag = level === 1 ? "h2" : level === 2 ? "h3" : level === 3 ? "h4" : "p";
  const classes = [
    "min-w-0 whitespace-pre-wrap wrap-anywhere",
    !level && !align && "max-w-[72ch]",
    display && "font-display",
    variant === "value" && "tabular-nums",
    !size && !level && !variant && "[.tp-canvas-pane_&]:text-ui",
    sizes[scale],
    weights[emphasis],
    tones[tone ?? preset.tone],
    alignment[align ?? "start"],
  ];
  return <Tag className={classes.filter(Boolean).join(" ")}>{text}</Tag>;
}
