import { ChevronRightIcon } from "@heroicons/react/16/solid";
import { type ComponentType, type ReactNode, type SVGProps, useId } from "react";

type Icon = ComponentType<SVGProps<SVGSVGElement>>;

/**
 * A collapsible section of the space panel, as v1's: a soft tinted heading band (28px) with the section's icon in
 * the 20px slot rows use, its name, a count, and a chevron; the body is the list. Open state is the caller's,
 * so it can be remembered.
 */
export function PanelSection({
  id,
  label,
  icon: Icon,
  count,
  open,
  onToggle,
  action,
  children,
}: {
  id: string;
  label: string;
  icon: Icon;
  count?: number;
  open: boolean;
  onToggle: () => void;
  /** One control drawn beside the toggle (never inside it), such as New job. */
  action?: ReactNode;
  children: ReactNode;
}) {
  const bodyId = useId();
  return (
    <section aria-label={label} data-panel-section={id} className="flex flex-col">
      <div className="group/h flex h-7 shrink-0 items-stretch rounded-sm bg-wash hover:bg-[color-mix(in_oklab,var(--color-ink)_8%,transparent)] coarse:h-10">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          title={open ? `Collapse ${label}` : `Expand ${label}`}
          className="flex min-w-0 flex-1 items-center rounded-sm pl-3 pr-2 text-left outline-offset-[-2px]"
        >
          <span className="flex size-5 shrink-0 items-center justify-center pl-0.5" aria-hidden="true">
            <Icon className="size-3.5 text-ink-subtle" />
          </span>
          <span className="min-w-0 flex-1 truncate pl-1 text-micro font-semibold text-ink-subtle">
            {label}
          </span>
          {count !== undefined ? (
            <span className="font-mono text-micro tabular-nums text-ink-subtle">{count}</span>
          ) : null}
          <ChevronRightIcon
            aria-hidden="true"
            className={`ml-2 size-3 shrink-0 text-ink-subtle transition-transform duration-200 ${open ? "rotate-90" : ""}`}
          />
        </button>
        {action ? <span className="flex shrink-0 items-center pr-1">{action}</span> : null}
      </div>
      {open ? (
        <div id={bodyId} className="flex flex-col py-0.5">
          {children}
        </div>
      ) : null}
    </section>
  );
}

/** A row in the panel: 32px on a pointer, 44px on touch, with the 20px icon slot every row shares. */
export const panelRow = (active: boolean) =>
  `flex h-8 items-center gap-0 rounded-sm pl-3 pr-3 text-ui outline-offset-[-2px] coarse:h-11 ${
    active ? "bg-sheet font-medium text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
  }`;
