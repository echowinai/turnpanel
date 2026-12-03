import { AdjustmentsHorizontalIcon, ArrowsPointingInIcon, PlusIcon } from "@heroicons/react/24/outline";
import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import { useState } from "react";
import { Link } from "react-router";
import { composerIconButton } from "./faces";

/** One tool row: a 28px icon tile, the label, and an optional trailing note (36px row). */
const rowClass =
  "flex min-h-9 w-full items-center justify-between gap-3 rounded-sm px-2 py-1 text-left outline-none transition-colors duration-[140ms] data-[highlighted]:bg-wash hover:bg-wash data-[disabled]:opacity-50 pointer-coarse:min-h-11";

function ToolRow({ icon, label, note }: { icon: ReactNode; label: string; note?: string | undefined }) {
  return (
    <>
      <span className="inline-flex min-w-0 items-center gap-3 text-ui text-ink">
        <span
          className="grid size-7 shrink-0 place-items-center rounded-[8px] bg-well text-ink-muted"
          aria-hidden="true"
        >
          {icon}
        </span>
        <span className="truncate">{label}</span>
      </span>
      {note ? <span className="shrink-0 text-micro text-ink-subtle">{note}</span> : null}
    </>
  );
}

/** The dropup behind the sliders icon (v1's ComposerToolsMenu): what the job can be asked to do besides reply. */
export interface ToolsMenuProps {
  /** Present only where the harness can compact and there is a job to compact. */
  onCompact?: (() => void) | undefined;
  compactBusy?: boolean | undefined;
  /** Where "another harness or model" starts a fresh job. */
  newJobHref?: string | undefined;
  /** The phone options sheet draws the same rows inline instead of behind a button. */
  presentation?: "popover" | "inline";
}

export function ToolsMenu({
  onCompact,
  compactBusy = false,
  newJobHref,
  presentation = "popover",
}: ToolsMenuProps) {
  const [open, setOpen] = useState(false);
  const nothing = !onCompact && !newJobHref;
  if (nothing) return null;

  if (presentation === "inline") {
    return (
      // biome-ignore lint/a11y/useSemanticElements: a labelled list of actions, not a form group
      <div role="group" aria-label="Tools and configuration" className="flex flex-col">
        {onCompact ? (
          <button type="button" className={rowClass} disabled={compactBusy} onClick={onCompact}>
            <ToolRow icon={<ArrowsPointingInIcon className="size-4" />} label="Compact the conversation" />
          </button>
        ) : null}
        {newJobHref ? (
          <Link to={newJobHref} className={rowClass}>
            <ToolRow icon={<PlusIcon className="size-4" />} label="Start a new job" />
          </Link>
        ) : null}
      </div>
    );
  }

  return (
    <DropdownMenu.Root open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          title="Compact, or start a new job"
          aria-label="Tools and configuration"
          className={composerIconButton(open ? "open" : "rest")}
        >
          <AdjustmentsHorizontalIcon className="size-4" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={8}
          className="composer-fade-in z-[100] w-72 overflow-y-auto rounded-md bg-sheet p-1.5 shadow-float dark:bg-well"
        >
          {onCompact ? (
            <DropdownMenu.Item className={rowClass} disabled={compactBusy} onSelect={onCompact}>
              <ToolRow
                icon={<ArrowsPointingInIcon className="size-4" />}
                label="Compact the conversation"
                note={compactBusy ? "Working" : undefined}
              />
            </DropdownMenu.Item>
          ) : null}
          {newJobHref ? (
            <DropdownMenu.Item asChild>
              <Link to={newJobHref} className={rowClass}>
                <ToolRow icon={<PlusIcon className="size-4" />} label="Start a new job" />
              </Link>
            </DropdownMenu.Item>
          ) : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
