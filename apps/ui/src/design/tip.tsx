import { Tooltip } from "radix-ui";
import type { ReactNode } from "react";
import { floatLayer } from "./button";

export const TipProvider = Tooltip.Provider;

/** A tooltip around one focusable child. Hover-only information must also be reachable by keyboard focus. */
export function Tip({
  label,
  side = "right",
  hidden = false,
  offset = 8,
  children,
}: {
  label: ReactNode;
  /** Keep the tip closed, for a tile whose context menu is open. */
  hidden?: boolean;
  side?: "top" | "right" | "bottom" | "left";
  /** The gap between the control and the tip, in pixels. */
  offset?: number;
  children: ReactNode;
}) {
  return (
    <Tooltip.Root delayDuration={120} open={hidden ? false : undefined}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          sideOffset={offset}
          className={`${floatLayer} fade-in z-50 max-w-64 rounded-sm px-3 py-2 text-ui`}
        >
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
