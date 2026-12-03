import type { ReactNode, Ref } from "react";

/**
 * Square icon button used in panel headers (v1's `PanelIconButton`). `pressed` makes it a toggle: on is the
 * splash tint, because a control that is switched on is an action state, not a selection. A `popup` trigger
 * reports `aria-expanded` instead, and `pressed` then only paints the tint ("a filter is on").
 */
export function PanelIconButton({
  label,
  onClick,
  children,
  pressed,
  popup,
  buttonRef,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
  pressed?: boolean;
  popup?: { expanded: boolean; controls?: string };
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={popup ? undefined : pressed}
      aria-haspopup={popup ? "dialog" : undefined}
      aria-expanded={popup?.expanded}
      aria-controls={popup?.expanded ? popup.controls : undefined}
      onClick={onClick}
      className={`rounded-[8px] p-1 transition-[color,background-color,transform] duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/40 active:scale-[0.97] ${
        pressed
          ? "bg-splash/12 text-splash-ink hover:bg-splash/15"
          : "text-ink-muted hover:bg-wash hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}
