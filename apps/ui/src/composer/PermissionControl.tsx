import {
  CheckIcon,
  ChevronDownIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { Popover } from "radix-ui";
import { type KeyboardEvent, type ReactNode, useState } from "react";
import { Button } from "../design/button";
import { ConfirmDialog, TONES } from "../design/kit";
import { ALWAYS_ALLOW_WARNING, alwaysAllowConfirmed, rememberAlwaysAllow } from "./always-allow";
import { composerIconButton } from "./faces";

export interface PermissionOption {
  id: string;
  label: string;
  description: string;
  /** "high" for a mode that acts without asking: marked in the list, and choosing it asks first. */
  risk?: "high" | undefined;
}

/** Ink for the high-risk state: warning ink, never the raw fill hue on text (design.md). */
const RISK_INK = "text-warning-ink";

const PERMISSION_TILE = (selected: boolean, risky: boolean): string =>
  `flex h-full min-w-0 flex-col justify-start gap-0.5 rounded-sm border px-2.5 py-1.5 text-left transition-[background-color,border-color,box-shadow] duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-sky/40 disabled:cursor-default disabled:opacity-60 pointer-coarse:min-h-11 ${
    selected
      ? risky
        ? "border-[color-mix(in_oklab,var(--color-warning)_52%,transparent)] bg-[color-mix(in_oklab,var(--color-warning)_13%,var(--color-sheet))] shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-warning)_12%,transparent)]"
        : "border-accent/35 bg-accent/10"
      : "border-line bg-well/45 hover:bg-wash"
  }`;

/**
 * The shield in the controls row (v1's ComposerApprovalSlider and engine permission control): what the job asks
 * before it acts. The modes are the harness's own; one that acts without asking is marked, tints the shield, and
 * asks before it is chosen: once per `confirmScope` (a job or a space), else every time. Without `onChange` the list
 * only shows the mode, with `locked` saying why.
 */
export function PermissionControl({
  modes,
  value,
  onChange,
  presentation = "icon",
  locked,
  note,
  side = "top",
  inlineConfirmation = false,
  confirmScope,
}: {
  inlineConfirmation?: boolean;
  /** `job:<id>` or `space:<id>`: a mode that acts without asking is confirmed once there (ticket #133). */
  confirmScope?: string | undefined;
  modes: readonly PermissionOption[];
  value: string;
  /** Absent when the person may not change the mode, or the harness can't change it now. */
  onChange?: ((id: string) => void) | undefined;
  presentation?: "icon" | "field" | "tiles";
  /** A short reason shown under the list when the mode can't be changed. */
  locked?: string | undefined;
  /** A short line under the list when it can be changed ("Applies from the next turn."). */
  note?: string | undefined;
  /** Where the list opens: above the composer, below a field on a page. */
  side?: "top" | "bottom";
}) {
  const [open, setOpen] = useState(false);
  const current = modes.find((m) => m.id === value);
  const name = current?.label ?? value;
  const title = `Permissions: ${name}`;
  const high = current?.risk === "high";
  const Icon = high ? ShieldExclamationIcon : ShieldCheckIcon;
  const { choose: pick, ui: confirmationUi } = usePermissionChoice({
    value,
    onChange,
    confirmScope,
    inlineConfirmation,
  });
  const choose = (mode: PermissionOption) => {
    setOpen(false);
    pick(mode);
  };

  if (presentation === "tiles") {
    return (
      <div className="@container flex flex-col gap-2">
        <div
          role="radiogroup"
          aria-label="Permissions"
          className="grid auto-rows-fr grid-cols-1 gap-2 @[19rem]:grid-cols-2 @[33rem]:grid-cols-3"
        >
          {modes.map((m) => {
            const selected = m.id === value;
            const risky = m.risk === "high";
            const ModeIcon = risky ? ShieldExclamationIcon : ShieldCheckIcon;
            return (
              /* biome-ignore lint/a11y/useSemanticElements: a choice tile holding an icon, title and description is a radio drawn as a button */
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={!onChange && !selected}
                onClick={() => choose(m)}
                className={PERMISSION_TILE(selected, risky)}
              >
                <span className="flex w-full items-center gap-2">
                  <ModeIcon
                    className={`size-4 shrink-0 ${risky ? RISK_INK : selected ? "text-accent-deep" : "text-ink-muted"}`}
                    aria-hidden="true"
                  />
                  <span
                    className={`min-w-0 flex-1 truncate text-ui font-semibold ${risky ? RISK_INK : "text-ink"}`}
                  >
                    {m.label}
                  </span>
                  {selected ? (
                    <CheckIcon
                      className={`size-4 shrink-0 ${risky ? RISK_INK : "text-accent-deep"}`}
                      aria-hidden="true"
                    />
                  ) : null}
                </span>
                <span className="block text-micro leading-snug text-ink-muted">{m.description}</span>
                {risky ? (
                  <span
                    className={`mt-0.5 inline-flex h-5 w-fit items-center rounded-full px-2 text-micro font-medium ${TONES.warning}`}
                  >
                    Acts without asking
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        {locked || note ? <p className="text-micro text-ink-subtle">{locked ?? note}</p> : null}
        {confirmationUi}
      </div>
    );
  }

  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={title}
            title={title}
            aria-haspopup="listbox"
            className={
              presentation === "field"
                ? `inline-flex h-10 w-full shrink-0 items-center gap-2 rounded-sm px-3 text-ui text-ink transition-[color,background-color,transform] duration-[140ms] active:scale-[.97] focus:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 pointer-coarse:h-11 ${
                    high ? "bg-warning/15 hover:bg-warning/25" : "bg-well hover:bg-wash"
                  }`
                : composerIconButton(open ? "open" : high ? "warn" : "rest")
            }
          >
            <Icon className={`h-4 w-4 shrink-0 ${high ? RISK_INK : ""}`} aria-hidden="true" />
            {presentation === "field" ? (
              <>
                <span className="min-w-0 flex-1 truncate text-left text-ui text-ink">{name}</span>
                <ChevronDownIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              </>
            ) : null}
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side={side}
            align="center"
            sideOffset={8}
            collisionPadding={8}
            className="composer-fade-in z-[100] max-h-80 w-[300px] overflow-y-auto rounded-md bg-sheet p-1.5 shadow-float dark:bg-well"
          >
            <PermissionList modes={modes} value={value} onPick={onChange ? choose : undefined} />
            {locked || note ? (
              <p className="px-3 pb-1 pt-2 text-micro text-ink-subtle">{locked ?? note}</p>
            ) : null}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      {confirmationUi}
    </>
  );
}

/**
 * Choosing a mode, with the ask before one that acts without asking (once per `confirmScope`, else every time):
 * `choose` for a picked mode, and `ui`, the confirmation to render, inline or as a dialog. Shared by the composer's
 * shield, the request panel and the job's top bar, so each asks the same way.
 */
export function usePermissionChoice({
  value,
  onChange,
  confirmScope,
  inlineConfirmation = false,
}: {
  value: string;
  onChange?: ((id: string) => void) | undefined;
  confirmScope?: string | undefined;
  inlineConfirmation?: boolean;
}): { choose: (mode: PermissionOption) => void; ui: ReactNode } {
  const [confirming, setConfirming] = useState<PermissionOption | null>(null);
  const choose = (mode: PermissionOption) => {
    if (!onChange || mode.id === value) return;
    if (mode.risk === "high" && !(confirmScope && alwaysAllowConfirmed(confirmScope))) setConfirming(mode);
    else onChange(mode.id);
  };
  const confirm = (mode: PermissionOption) => {
    if (confirmScope) rememberAlwaysAllow(confirmScope);
    onChange?.(mode.id);
    setConfirming(null);
  };
  const ui = (
    <>
      {inlineConfirmation && confirming ? (
        <fieldset
          aria-label="Confirm permission mode"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setConfirming(null);
            }
          }}
          className="flex flex-col gap-2 rounded-md bg-warning/15 p-3"
        >
          <p role="status" className="text-ui text-warning-ink">
            {ALWAYS_ALLOW_WARNING}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" autoFocus onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button variant="neutral" onClick={() => confirm(confirming)}>
              Use {confirming.label}
            </Button>
          </div>
        </fieldset>
      ) : null}
      <ConfirmDialog
        open={!inlineConfirmation && confirming !== null}
        onOpenChange={(o) => {
          if (!o) setConfirming(null);
        }}
        title="Let the harness act without asking?"
        confirmLabel="Use this mode"
        onConfirm={() => {
          if (confirming) confirm(confirming);
        }}
      >
        {confirming ? (
          <p className="text-ui text-ink">
            {confirming.label}: {confirming.description}
          </p>
        ) : null}
        <p className={`rounded-md px-3 py-2 text-ui ${TONES.warning}`}>
          {ALWAYS_ALLOW_WARNING} Nothing asks for your approval until you switch back.
        </p>
      </ConfirmDialog>
    </>
  );
  return { choose, ui };
}

/**
 * The modes as a list of options, each with its label and what it means, the current one ticked and one that acts
 * without asking marked. Without `onPick` it only shows them. Arrow keys move between the options.
 */
export function PermissionList({
  modes,
  value,
  onPick,
}: {
  modes: readonly PermissionOption[];
  value: string;
  onPick?: ((mode: PermissionOption) => void) | undefined;
}) {
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const options = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=option]:not(:disabled)")];
    const at = options.indexOf(document.activeElement as HTMLButtonElement);
    const next = options[(at + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length];
    if (!next) return;
    e.preventDefault();
    next.focus();
  };
  return (
    <div role="listbox" aria-label="Permissions" className="flex flex-col gap-1" onKeyDown={move}>
      {modes.map((m) => {
        const selected = m.id === value;
        const risky = m.risk === "high";
        return (
          <button
            key={m.id}
            type="button"
            role="option"
            aria-selected={selected}
            disabled={!onPick && !selected}
            onClick={() => onPick?.(m)}
            className={`flex min-h-9 w-full items-start gap-2 rounded-sm px-3 py-2 text-left transition-colors duration-[140ms] focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-splash/50 disabled:opacity-60 pointer-coarse:min-h-11 ${
              selected ? (risky ? "bg-warning/15" : "bg-splash/10") : onPick ? "hover:bg-wash" : ""
            }`}
          >
            <span className="min-w-0 flex-1">
              <span
                className={`flex flex-wrap items-center gap-2 text-ui font-semibold ${risky ? RISK_INK : "text-ink"}`}
              >
                {m.label}
                {risky ? (
                  <span
                    className={`inline-flex h-5 items-center rounded-full px-2 text-micro font-medium ${TONES.warning}`}
                  >
                    Acts without asking
                  </span>
                ) : null}
              </span>
              <span className="mt-0.5 block text-micro leading-snug text-ink-muted">{m.description}</span>
            </span>
            <span className="w-3.5 shrink-0 pt-0.5">
              {selected ? (
                <CheckIcon
                  className={`size-3.5 ${risky ? RISK_INK : "text-splash-ink"}`}
                  aria-hidden="true"
                />
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}
