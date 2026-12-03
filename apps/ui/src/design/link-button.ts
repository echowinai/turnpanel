/** A link that looks like a Button, for navigation that must stay a real anchor. */
const base =
  "inline-flex items-center justify-center gap-2 rounded-sm px-4 h-10 text-ui font-medium transition-[background-color,transform] duration-[140ms] ease-out active:scale-[.97]";
const variants = {
  primary: "bg-primary text-primary-content hover:brightness-[.88]",
  tonal:
    "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink hover:brightness-[.96]",
  neutral: "bg-well text-ink hover:bg-wash",
  ghost: "text-ink-muted hover:bg-wash hover:text-ink",
} as const;
export const buttonLinkClass = (variant: keyof typeof variants = "neutral", size: "md" | "sm" = "md") =>
  `${base} ${variants[variant]} ${size === "sm" ? "!h-8 !px-3 coarse:!h-11" : ""}`;
