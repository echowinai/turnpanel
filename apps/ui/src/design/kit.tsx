import type { UseQueryResult } from "@tanstack/react-query";
import type { ApiError } from "@turnpanel/api";
import { Dialog } from "radix-ui";
import { type ReactNode, useId } from "react";
import type { ContextMenuNodes } from "../context-menu/ContextMenu";
import { Button, floatLayer } from "./button";
import { useRowMenu } from "./row-menu";
import { useEmbedded } from "./SettingsLayout";

/**
 * The small shared pieces of every screen: a page, a group, a row, a chip, a callout, the loading, empty and
 * error states, and a confirmation. Screens compose these so spacing, tone and wording stay in one place
 * (design.md: extend a primitive before inventing one).
 */

/**
 * A page on the sheet, and the one header every page shares: the title, at most one line saying what the page
 * is for, and the page's actions on the right (the one primary action last). The column is 72ch; `wide` is for
 * tables and two-column pages.
 */
export function Page({
  title,
  description,
  intro,
  actions,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** The old name for `description`. */
  intro?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const embedded = useEmbedded();
  const line = description ?? intro;
  // Inside Settings the layout shows the title and description; only the page's own actions stay.
  if (embedded)
    return (
      <div className="flex min-w-0 flex-col gap-6">
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
        {children}
      </div>
    );
  // Pages use the whole width of the content column; prose inside keeps its own measure (the header's
  // description is held to 60ch).
  return (
    <div className="flex w-full flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8">
      <PageHeader title={title} description={line} actions={actions} />
      {children}
    </div>
  );
}

/** Just the header, for pages that lay out their own body (the job page, the files browser). */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
      {/* A 16rem basis, so on a phone the actions wrap under the title instead of squeezing it. */}
      <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1">
        <h1 className="font-display text-h2 font-semibold [overflow-wrap:anywhere]">{title}</h1>
        {description ? <p className="max-w-[60ch] text-ui text-ink-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/** The column that holds a page's sections: 48px between them (design.md: spacing). */
export function Sections({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-10 sm:gap-12">{children}</div>;
}

/** A labelled section inside a page: a title (weight 600), an optional line under it, actions on the right. */
export function Group({
  title,
  note,
  actions,
  children,
}: {
  title: string;
  note?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 id={id} className="font-display text-h3 font-semibold">
          {title}
        </h2>
        {actions}
      </div>
      {note ? <p className="-mt-2 max-w-[60ch] text-ui text-ink-muted">{note}</p> : null}
      {children}
    </section>
  );
}
export { Group as Section };

/**
 * The settings row, used on every settings page: the setting's name and at most one line of detail on the left,
 * its one control on the right. Under 640px the control drops below. Rows sit in a SettingsList.
 */
export function SettingRow({
  label,
  hint,
  children,
  htmlFor,
  align = "center",
}: {
  label: ReactNode;
  hint?: ReactNode;
  /** The control, or the current value as plain text. */
  children?: ReactNode;
  htmlFor?: string;
  /** `top` for a control taller than one line (a picker, a grid): the name then sits level with its first line. */
  align?: "center" | "top";
}) {
  const top = align === "top";
  return (
    <div
      className={`flex min-h-14 flex-col gap-2 px-4 py-3 sm:flex-row sm:justify-between sm:gap-6 ${top ? "sm:items-start" : "sm:items-center"}`}
    >
      <div className={`flex min-w-0 flex-col gap-0.5 ${top ? "sm:pt-2.5" : ""}`}>
        <label htmlFor={htmlFor} className="text-ui font-medium text-ink">
          {label}
        </label>
        {hint ? <span className="text-micro text-ink-subtle">{hint}</span> : null}
      </div>
      {children ? (
        <div className={`flex shrink-0 gap-2 sm:max-w-[55%] ${top ? "items-start" : "items-center"}`}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

/** One level of containment: settings rows on a well, no borders, no hairlines. */
export function SettingsList({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-1 rounded-md border-0 bg-well p-1 [&_.bg-well]:!bg-sheet">
      {label ? <legend className="sr-only">{label}</legend> : null}
      {children}
    </fieldset>
  );
}

/** One idea per row: a title, at most one line of detail, one trailing control or status. 48px (56px on touch). */
export function ListRow({
  title,
  detail,
  leading,
  trailing,
  stackTrailing = false,
  className = "",
  menu,
  menuLabel,
}: {
  /** Right-click and long-press rows, built when the menu opens. The row's own buttons stay. */
  menu?: () => ContextMenuNodes;
  menuLabel?: string;
  title: ReactNode;
  detail?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  /** On a phone, drop the trailing controls under the title instead of squeezing it. */
  stackTrailing?: boolean;
  className?: string;
}) {
  const row = useRowMenu(menuLabel ?? "Actions", menu ?? (() => []), Boolean(menu));
  return (
    <li
      {...row.props}
      className={`flex min-h-12 items-center gap-3 rounded-sm px-3 py-1.5 hover:bg-wash coarse:min-h-14 ${stackTrailing ? "max-sm:flex-wrap" : ""} ${className}`}
    >
      {leading}
      <div className="min-w-0 flex-1">
        <div
          className="truncate text-ui font-medium text-ink"
          title={typeof title === "string" ? title : undefined}
        >
          {title}
        </div>
        {detail ? (
          <div
            className="truncate text-micro text-ink-subtle"
            title={typeof detail === "string" ? detail : undefined}
          >
            {detail}
          </div>
        ) : null}
      </div>
      {trailing ? (
        <div
          className={`flex shrink-0 items-center gap-2 ${stackTrailing ? "max-sm:basis-full max-sm:justify-end max-sm:pl-11" : ""}`}
        >
          {trailing}
        </div>
      ) : null}
      {row.menu}
    </li>
  );
}

// Full class names, not built from a hue at run time: Tailwind only generates classes it can read in the source.
export const TONES = {
  neutral: "bg-well text-ink-muted",
  info: "bg-[color-mix(in_oklab,var(--color-sky)_14%,var(--color-sheet))] text-ink",
  success: "bg-[color-mix(in_oklab,var(--color-accent)_14%,var(--color-sheet))] text-accent-deep",
  warning: "bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] text-warning-ink",
  danger: "bg-[color-mix(in_oklab,var(--color-error)_14%,var(--color-sheet))] text-error-ink",
  splash: "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink",
} as const;
export type Tone = keyof typeof TONES;

/** A small status word. The word carries the state; colour only backs it up. */
export function Chip({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`inline-flex h-6 items-center rounded-full px-3 text-micro font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

/** A block that says something the person should read; `role="alert"` only for errors. */
export function Callout({
  tone = "info",
  title,
  children,
  role,
}: {
  tone?: Tone;
  title?: string;
  children: ReactNode;
  role?: "alert" | "status";
}) {
  return (
    <div role={role} className={`flex flex-col gap-1 rounded-md px-4 py-3 text-ui ${TONES[tone]}`}>
      {title ? <p className="font-semibold">{title}</p> : null}
      <div>{children}</div>
    </div>
  );
}

/** Same geometry as a loaded ListRow: a dot and two lines of bones. */
export function RowsSkeleton({ label, rows = 4 }: { label: string; rows?: number }) {
  return (
    <ul aria-busy="true" aria-label={label} className="flex flex-col">
      {Array.from({ length: rows }, (_, i) => (
        <li key={i} className="flex min-h-12 items-center gap-3 px-3 py-1.5 coarse:min-h-14">
          <span className="skeleton size-3 shrink-0 rounded-full" />
          <div className="flex flex-1 flex-col gap-1.5">
            <span className="skeleton h-3.5 w-1/2" />
            <span className="skeleton h-3 w-1/3" />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Same geometry as a SettingsList: rows with a label bone and a control bone. */
export function SettingsSkeleton({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className="flex flex-col gap-1 rounded-md bg-well p-1"
    >
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex min-h-14 items-center justify-between gap-6 px-4 py-3">
          <div className="flex flex-col gap-1.5">
            <span className="skeleton h-3.5 w-32" />
            <span className="skeleton h-3 w-48" />
          </div>
          <span className="skeleton h-8 w-24" />
        </div>
      ))}
    </div>
  );
}

/**
 * The sheet while the next page is on its way (switching spaces, a page's code still loading): bones in the
 * layout that is coming, so the sheet is never an empty grey area. They fade in after a moment (`skeleton-late`),
 * so a quick switch shows nothing at all instead of a flash.
 */
export function PageSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className="skeleton-late flex w-full flex-col gap-6 px-4 py-6 sm:px-6 sm:py-8"
    >
      <div className="flex flex-col gap-2">
        <span className="skeleton h-7 w-48" />
        <span className="skeleton h-3.5 w-72 max-w-full" />
      </div>
      <div className="flex flex-col gap-3">
        <span className="skeleton h-14 w-full" />
        <span className="skeleton h-14 w-full" />
        <span className="skeleton h-14 w-2/3" />
      </div>
    </div>
  );
}

/** Same geometry as the job page: its title, a few turns of the chat and the composer at the foot. */
export function ChatSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="skeleton-late flex min-h-full flex-col">
      <div className="mx-auto flex w-full max-w-[860px] px-4 pt-2 pb-1 sm:px-8 sm:pt-4 sm:pb-3">
        <span className="skeleton h-6 w-64 max-w-full" />
      </div>
      <div className="mx-auto flex w-full max-w-[860px] flex-1 flex-col gap-3 px-4 pb-4 sm:px-8">
        <span className="skeleton ml-auto h-12 w-1/2" />
        <span className="skeleton h-20 w-4/5" />
        <span className="skeleton h-8 w-3/5" />
      </div>
      <div className="mx-auto w-full max-w-[860px] px-4 pb-4 sm:px-8">
        <span className="skeleton block h-24 w-full rounded-xl" />
      </div>
    </div>
  );
}

/** Same geometry as an app opening (AppFrame's loading state): its icon and name in the middle of the sheet. */
export function AppSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={label}
      className="skeleton-late flex h-full min-h-48 flex-col items-center justify-center gap-2"
    >
      <span className="skeleton size-12 rounded-xl" />
      <span className="skeleton h-4 w-24" />
    </div>
  );
}

/** What went wrong in plain words, and one way to try again. */
export function ErrorBlock({ error, onRetry }: { error: ApiError | Error; onRetry?: () => void }) {
  return (
    <div
      role="alert"
      className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md px-4 py-3 text-ui ${TONES.danger}`}
    >
      <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{error.message}</p>
      {onRetry ? (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </div>
  );
}

/**
 * Nothing here yet: what is missing in one line, and the one action that helps. Left-aligned in the page's
 * flow, no illustration.
 */
export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-start gap-3 rounded-md bg-well px-4 py-5">
      <div className="flex flex-col gap-1">
        <p className="text-body font-medium text-ink">{title}</p>
        {children ? <p className="max-w-[60ch] text-ui text-ink-muted">{children}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** Loading, error (with retry) and empty states for one query; `children` gets the data. */
export function Loaded<T>({
  query,
  label,
  empty,
  isEmpty,
  rows,
  skeleton,
  children,
}: {
  query: UseQueryResult<T, ApiError>;
  label: string;
  /** An EmptyState, or a plain sentence. */
  empty?: ReactNode;
  isEmpty?: (data: T) => boolean;
  rows?: number;
  /** A skeleton that matches the loaded layout, when it isn't a list of rows. */
  skeleton?: ReactNode;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending) return skeleton ?? <RowsSkeleton label={label} rows={rows} />;
  if (query.isError) return <ErrorBlock error={query.error} onRetry={() => void query.refetch()} />;
  if (isEmpty?.(query.data)) {
    return typeof empty === "string" ? <p className="text-ui text-ink-muted">{empty}</p> : empty;
  }
  return <>{children(query.data)}</>;
}

/** A reserved line for the result of a write: it keeps its height so the form never jumps. */
export function Outcome({ error, done }: { error?: Error | null; done?: ReactNode }) {
  return (
    <p
      role={error ? "alert" : "status"}
      className={`min-h-5 text-ui ${error ? "text-error-ink" : "text-ink-muted"}`}
    >
      {error ? error.message : done}
    </p>
  );
}

/**
 * A labelled field: the label is always visible, the hint sits under the control, and a field error sits there
 * instead of it, in words, next to the control it is about.
 */
export function Labeled({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: ReactNode;
  /** Replaces the hint while the value is wrong. */
  error?: string | null;
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed in as children, inside the label
    <label className="flex flex-col gap-2 text-ui font-medium text-ink-muted">
      {label}
      {children}
      {error ? (
        <span role="alert" className="text-micro font-normal text-error-ink">
          {error}
        </span>
      ) : hint ? (
        <span className="text-micro font-normal text-ink-subtle">{hint}</span>
      ) : null}
    </label>
  );
}

export { Check, RadioGroup, Select, Switch } from "./controls";

/** A meter for a quantity with a known total (memory, disk, a download). Always carries its figure in words. */
export function Meter({
  value,
  max,
  label,
  warn = true,
}: {
  value: number;
  max: number;
  label: string;
  /** Turns amber near the top, for a quantity that can run out (memory, disk). Off for progress. */
  warn?: boolean;
}) {
  const fraction = max > 0 ? Math.min(1, value / max) : 0;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a native meter can't be styled to the design's flat track
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(value, max)}
      className="h-2 w-full overflow-hidden rounded-full bg-line"
    >
      <div
        className={`h-full rounded-full ${warn && fraction > 0.9 ? "bg-warning" : "bg-[var(--color-splash)]"}`}
        style={{ width: `${fraction * 100}%` }}
      />
    </div>
  );
}

/** A confirmation that says what is affected first (design.md: protect real work without fear). */
export function ConfirmDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  title,
  children,
  confirmLabel,
  cancelLabel = "Cancel",
  danger = false,
  pending = false,
  confirmDisabled = false,
  error,
  onConfirm,
  secondary,
}: {
  open: boolean;
  onCloseAutoFocus?: (event: Event) => void;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  /** A second way to go ahead, between Cancel and the confirm button ("Update when jobs finish"). */
  secondary?: { label: string; onClick: () => void };
  cancelLabel?: string;
  danger?: boolean;
  pending?: boolean;
  /** Keeps the confirm button off until something in `children` (a "yes, I understand" box) is done. */
  confirmDisabled?: boolean;
  error?: Error | null;
  onConfirm: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fade-in fixed inset-0 z-40 bg-scrim" />
        <Dialog.Content
          onCloseAutoFocus={onCloseAutoFocus}
          aria-describedby={undefined}
          className={`${floatLayer} pop-in fixed left-1/2 top-[10dvh] z-50 flex max-h-[80dvh] overflow-y-auto overscroll-contain w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-4 rounded-lg p-6 max-sm:bottom-[var(--keyboard-inset,0px)] max-sm:max-h-[calc(100dvh-var(--keyboard-inset,0px)-var(--safe-top)-1rem)] max-sm:pb-[calc(1.5rem+var(--safe-bottom))] max-sm:left-0 max-sm:top-auto max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none`}
        >
          <Dialog.Title className="font-display text-h3 font-semibold">{title}</Dialog.Title>
          <div className="flex flex-col gap-2 text-body text-ink-muted">{children}</div>
          <Outcome error={error} />
          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close asChild>
              <Button variant="ghost">{cancelLabel}</Button>
            </Dialog.Close>
            {secondary ? (
              <Button variant="tonal" disabled={pending} onClick={secondary.onClick}>
                {secondary.label}
              </Button>
            ) : null}
            <Button
              variant={danger ? "danger" : "primary"}
              disabled={pending || confirmDisabled}
              onClick={onConfirm}
            >
              {pending ? "Working" : confirmLabel}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * A dialog for a short form (invite, create key, add provider). On a phone it is a bottom sheet that rides above the
 * on-screen keyboard (`--keyboard-inset`, useKeyboardOpen) and scrolls within the space left.
 */
export function FormDialog({
  open,
  onOpenChange,
  title,
  children,
  wide = false,
  aboveDrawer = false,
  onEscapeKeyDown,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  children: ReactNode;
  /** For a dialog with a toolbar (the folder browser). */
  wide?: boolean;
  aboveDrawer?: boolean;
  /** Called before Escape closes the dialog; `preventDefault` keeps it open (a text field using Escape itself). */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={`fade-in fixed inset-0 ${aboveDrawer ? "z-[80]" : "z-40"} bg-scrim`} />
        <Dialog.Content
          aria-describedby={undefined}
          onEscapeKeyDown={onEscapeKeyDown}
          className={`${floatLayer} pop-in fixed left-1/2 top-[10vh] ${aboveDrawer ? "z-[90]" : "z-50"} flex max-h-[80vh] ${wide ? "w-[min(44rem,calc(100vw-2rem))]" : "w-[min(32rem,calc(100vw-2rem))]"} -translate-x-1/2 flex-col gap-4 overflow-y-auto rounded-lg p-6 max-sm:bottom-[var(--keyboard-inset,0px)] max-sm:left-0 max-sm:top-auto max-sm:max-h-[calc(100dvh-var(--keyboard-inset,0px)-var(--safe-top)-1rem)] max-sm:w-full max-sm:translate-x-0 max-sm:rounded-b-none max-sm:pb-[calc(1.5rem+var(--safe-bottom))]`}
        >
          <Dialog.Title className="font-display text-h3 font-semibold">{title}</Dialog.Title>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
