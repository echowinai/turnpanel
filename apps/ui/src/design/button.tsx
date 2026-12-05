import type { ButtonHTMLAttributes, Ref } from "react";

const base =
  "inline-flex items-center justify-center gap-2 rounded-sm px-4 py-2 min-h-10 max-w-full text-center leading-snug whitespace-normal coarse:min-h-11 coarse:min-w-11 text-ui font-medium transition-[background-color,transform] duration-[140ms] ease-out active:scale-[.97] disabled:opacity-50 disabled:pointer-events-none";

const variants = {
  /** The screen's one recommended action: signature Prism gradient with dark ink on Obsidian, obsidian gradient on Pearl. */
  primary: "prism-btn bg-primary text-primary-content font-semibold",
  /** A second emphasised action: the splash tint with its ink and a hairline. */
  tonal:
    "border border-[color-mix(in_oklab,var(--color-splash)_26%,transparent)] bg-[color-mix(in_oklab,var(--color-splash)_13%,var(--color-sheet))] text-splash-ink hover:brightness-[1.04]",
  neutral: "border border-line bg-well text-ink hover:bg-wash",
  ghost: "text-ink-muted hover:bg-wash hover:text-ink",
  danger:
    "border border-[color-mix(in_oklab,var(--color-error)_28%,transparent)] bg-[color-mix(in_oklab,var(--color-error)_13%,var(--color-sheet))] text-error-ink hover:brightness-[1.04]",
} as const;

const sizes = {
  /** 40px: the page's actions and every form's submit. */
  md: "",
  /** 32px (44px on touch): an action inside a row or a filter bar. */
  sm: "!min-h-8 !h-auto !py-1.5 !px-3 coarse:!min-h-11",
} as const;

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement> | undefined;
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
}

export function Button({
  variant = "neutral",
  size = "md",
  className = "",
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button type={type} className={`${base} ${variants[variant]} ${sizes[size]} ${className}`} {...rest} />
  );
}

/** A 40px square icon-only button; `label` is its accessible name. */
export function IconButton({
  label,
  className = "",
  children,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <button
      type={type}
      aria-label={label}
      className={`inline-flex size-10 coarse:min-h-11 coarse:min-w-11 items-center justify-center rounded-sm text-ink-muted transition-[background-color,transform] duration-[140ms] ease-out hover:bg-wash hover:text-ink active:scale-[.97] disabled:pointer-events-none disabled:opacity-50 ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

/** Classes shared by text inputs: well fill, no border at rest, a splash hairline and ring on focus. */
export const field =
  "h-10 coarse:min-h-11 w-full rounded-sm bg-well px-3 text-ui text-ink placeholder:text-ink-subtle transition-[background-color,box-shadow] duration-[240ms] ease-out hover:bg-wash focus:bg-sheet focus:outline-none focus:shadow-[0_0_0_1px_var(--color-splash),0_0_0_4px_color-mix(in_oklab,var(--color-splash)_28%,transparent)]";

/** A floating layer: sheet fill, one hairline, no shadow. */
export const floatLayer = "bg-sheet shadow-float text-ink";

/** A menu or list row: 36px, wash on hover or keyboard highlight; a disabled one is faded and inert. */
export const menuItem =
  "flex h-9 coarse:min-h-11 w-full items-center gap-2 rounded-sm px-3 text-ui text-ink outline-none data-[highlighted]:bg-wash hover:bg-wash data-[disabled]:cursor-default data-[disabled]:opacity-50 data-[disabled]:hover:bg-transparent";
