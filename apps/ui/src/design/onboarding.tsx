import {
  CheckCircleIcon,
  CheckIcon,
  ExclamationTriangleIcon,
  InformationCircleIcon,
  MinusIcon,
  XCircleIcon,
} from "@heroicons/react/20/solid";
import { type ReactNode, useEffect, useRef } from "react";
import { m, rise, staggerGroup } from "../motion";
import { startWindowDrag, useWindowState } from "../shell/window-chrome";
import { Button } from "./button";
import { TONES, type Tone } from "./kit";

/**
 * The pieces every first-run page is made of: a calm full-height shell (setup, sign-in, password links), a
 * quiet progress indicator, a heading that takes focus when the page changes, an outcome block that says what
 * actually happened, and a footer with one primary action. Pages compose these; none of them is a dialog.
 */

/** Moves focus to the page's heading when it appears, so a keyboard or screen reader user lands on the new page. */
export function useFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);
  return ref;
}

/** The brand panel's words beside a page: a short headline and a line under it. */
export interface BrandCopy {
  headline: string;
  text: string;
}

/**
 * The sheet on the frame, filling the viewport, split in two (screens.md section 3). From `lg` up the left
 * 40% is a quiet brand panel (the mark, the page's headline and line, the step list); below it a compact
 * header carries the mark and the progress row. The right side holds the page, centred at a readable measure
 * and scrolling inside the sheet.
 */
export function OnboardingShell({
  children,
  progress,
  steps,
  brand,
  width = "md",
  pageKey,
  status,
}: {
  children: ReactNode;
  /** The compact progress row, shown below `lg` only. */
  progress?: ReactNode;
  /** The vertical step list in the brand panel, shown from `lg` up. */
  steps?: ReactNode;
  brand?: BrandCopy;
  width?: "sm" | "md" | "lg";
  /** Changes with the page, so each page's entrance plays once and its heading takes focus. */
  pageKey?: string;
  /** Something the person can carry on beside, such as a download, under the page at its measure. */
  status?: ReactNode;
}) {
  // The shell fills the window; the page keeps a readable measure: forms stay narrow, picture-led pages go wide.
  const max = { sm: "max-w-sm", md: "max-w-[36rem]", lg: "max-w-[56rem]" }[width];
  // In the Mac app the window's buttons sit over the top left corner (the title bar is overlaid): the sheet fills
  // the window edge to edge, so they rest on it instead of on a strip of frame beside a rounded corner.
  const edge = (useWindowState()?.macInset ?? 0) > 0;
  return (
    <div className={`fixed inset-0 bg-frame ${edge ? "" : "p-2"}`}>
      {edge ? (
        // Where the window is dragged from, as the title bar is elsewhere in the app.
        <div
          aria-hidden="true"
          onMouseDown={(e) => e.button === 0 && startWindowDrag()}
          className="fixed inset-x-0 top-0 z-10 h-7"
        />
      ) : null}
      <div
        className={`flex h-full w-full overflow-hidden bg-sheet ${edge ? "" : "rounded-lg max-sm:rounded-md"}`}
      >
        <aside className="onboarding-art hidden w-2/5 max-w-[40rem] shrink-0 flex-col justify-between gap-10 overflow-y-auto p-10 lg:flex xl:p-14">
          <BrandMark />
          <div className="flex flex-col gap-4">
            <p className="font-display text-h1 font-semibold text-title-ink">
              {brand?.headline ?? "Your agents, on your machine."}
            </p>
            <p className="max-w-sm text-body text-ink-muted">
              {brand?.text ?? "A calm place to run AI work, with your data kept where you can see it."}
            </p>
          </div>
          <div className="min-h-24">{steps}</div>
        </aside>
        <div
          key={pageKey}
          className="flex min-w-0 flex-1 flex-col overflow-y-auto scroll-pb-48 sm:scroll-pb-32"
        >
          <header className={`flex flex-col gap-4 px-4 sm:px-8 lg:hidden ${edge ? "pt-11" : "pt-5 sm:pt-6"}`}>
            <BrandMark />
            {/* Reserved: pages without progress keep their heading where it is on every other page. */}
            <div className="min-h-9">{progress}</div>
          </header>
          <m.main
            initial="hidden"
            animate="show"
            variants={staggerGroup}
            className={`mx-auto flex w-full flex-1 flex-col gap-6 px-4 py-8 sm:px-8 sm:pb-12 sm:pt-[8vh] lg:justify-center lg:px-12 lg:py-12 ${max}`}
          >
            {children}
          </m.main>
          {status ? <div className={`mx-auto w-full px-4 pb-6 sm:px-8 lg:px-12 ${max}`}>{status}</div> : null}
        </div>
      </div>
    </div>
  );
}

/** The TurnPanel mark and name, as in the title bar. */
function BrandMark() {
  return (
    <p className="flex items-center gap-2.5 font-display text-body font-semibold text-title-ink">
      <img
        src="/brand/brand-icon-32.png"
        srcSet="/brand/brand-icon-64.png 2x"
        alt=""
        aria-hidden="true"
        className="prism-brand-mark size-7 rounded-[8px]"
      />
      <span>
        TurnPanel<span className="text-accent">.</span>
      </span>
    </p>
  );
}

/**
 * The brand panel's vertical step list: done, skipped, current and to do, one line each. State is in the words for
 * assistive tech; the marker only backs it up. Not controls, like the compact row.
 */
export function StepList({ steps }: { steps: readonly ProgressStep[] }) {
  return (
    <nav aria-label="Setup steps">
      <ol className="flex flex-col gap-2.5">
        {steps.map((s, i) => {
          const current = s.state === "current";
          const finished = s.state === "done" || s.state === "skipped";
          return (
            <li
              key={s.id}
              aria-current={current ? "step" : undefined}
              className={`flex items-center gap-3 text-ui ${current ? "font-semibold text-ink" : finished ? "text-ink-muted" : "text-ink-subtle"}`}
            >
              <span
                aria-hidden="true"
                className={`grid size-5 shrink-0 place-items-center rounded-full text-[0.6875rem] transition-colors duration-[240ms] ${
                  current
                    ? "bg-primary font-semibold text-primary-content"
                    : s.state === "done"
                      ? "bg-accent text-sheet"
                      : s.state === "skipped"
                        ? "bg-ink-subtle/25 text-ink-muted"
                        : "border-[1.5px] border-ink-subtle/45"
                }`}
              >
                {s.state === "done" ? (
                  <CheckIcon className="size-3" />
                ) : s.state === "skipped" ? (
                  <MinusIcon className="size-3" />
                ) : current ? (
                  i + 1
                ) : (
                  ""
                )}
              </span>
              <span>{s.label}</span>
              {finished ? (
                <span className="sr-only">{s.state === "skipped" ? "(skipped)" : "(complete)"}</span>
              ) : null}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** One entrance for a block of the page: rises 12px and settles once. */
export function Rise({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <m.div variants={rise} className={className}>
      {children}
    </m.div>
  );
}

/** The page's single h1. It takes focus on arrival; `hero` is the larger welcome size. */
export function StepHeading({
  title,
  intro,
  hero = false,
}: {
  title: string;
  intro?: ReactNode;
  hero?: boolean;
}) {
  const ref = useFocusOnMount<HTMLHeadingElement>();
  useEffect(() => {
    document.title = `${title} - TurnPanel`;
  }, [title]);
  return (
    <Rise className="flex flex-col gap-3">
      <h1
        ref={ref}
        tabIndex={-1}
        className={`font-display font-semibold outline-none ${hero ? "text-display" : "text-h1"}`}
      >
        {title}
      </h1>
      {intro ? <p className="text-body text-ink-muted">{intro}</p> : null}
    </Rise>
  );
}

export type ProgressState = "done" | "skipped" | "current" | "todo";

export interface ProgressStep {
  id: string;
  label: string;
  state: ProgressState;
}

const BAR: Record<ProgressState, string> = {
  done: "bg-[color-mix(in_oklab,var(--color-splash)_50%,var(--color-sheet))]",
  skipped: "bg-[color-mix(in_oklab,var(--color-splash)_20%,var(--color-sheet))]",
  current: "bg-[var(--color-splash)]",
  todo: "bg-line",
};

/**
 * A quiet row of segments, one per step, with the step's name and position in words. Colour only backs the
 * words up: every segment's state is in its accessible text. It is a list, not tabs: steps are reached by
 * doing them, so the segments are not controls.
 */
export function StepProgress({
  steps,
  showTotal = true,
}: {
  steps: readonly ProgressStep[];
  /** False while the number of steps is not settled yet (before the account exists). */
  showTotal?: boolean;
}) {
  const index = steps.findIndex((s) => s.state === "current");
  const current = steps[index];
  return (
    <nav aria-label="Setup progress" className="flex flex-col gap-2">
      <ol className="flex gap-1">
        {steps.map((s) => (
          <li
            key={s.id}
            aria-current={s.state === "current" ? "step" : undefined}
            className="flex flex-1 flex-col"
          >
            <span className={`h-1 rounded-full transition-colors duration-[240ms] ${BAR[s.state]}`} />
            <span className="sr-only">
              {s.label}
              {s.state === "done" ? ", done" : s.state === "skipped" ? ", skipped" : ""}
            </span>
          </li>
        ))}
      </ol>
      {current ? (
        <p className="text-micro text-ink-subtle">
          Step {index + 1}
          {showTotal ? ` of ${steps.length}` : ""}: {current.label}
        </p>
      ) : null}
    </nav>
  );
}

const OUTCOME_ICON: Partial<Record<Tone, typeof CheckCircleIcon>> = {
  success: CheckCircleIcon,
  warning: ExclamationTriangleIcon,
  danger: XCircleIcon,
  info: InformationCircleIcon,
};
const ICON_INK: Partial<Record<Tone, string>> = {
  success: "text-accent-deep",
  warning: "text-warning-ink",
  danger: "text-error-ink",
  info: "text-ink-muted",
};

/**
 * What actually happened, in plain words: a tinted block with a glyph and a title, and the detail under it.
 * `danger` is announced as an alert, everything else as a status. The state is in the words, not the colour.
 */
export function OutcomeBlock({
  tone = "neutral",
  title,
  children,
  action,
}: {
  tone?: Tone;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  const Icon = OUTCOME_ICON[tone];
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={`flex items-start gap-3 rounded-md px-4 py-3 text-ui ${tone === "neutral" ? "bg-well" : TONES[tone]}`}
    >
      {Icon ? <Icon aria-hidden="true" className={`mt-px size-5 shrink-0 ${ICON_INK[tone]}`} /> : null}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-semibold text-ink">{title}</p>
        {children ? <div className="text-ink-muted [overflow-wrap:anywhere]">{children}</div> : null}
        {action ? <div className="mt-2">{action}</div> : null}
      </div>
    </div>
  );
}

/**
 * The footer of a step: the one primary action, a plain "Skip for now" where the step allows it, and Back.
 * On a phone the primary action is full width and sits first, so it is the easiest thing to reach.
 */
export function StepFooter({
  primary,
  onBack,
  onSkip,
  skipLabel = "Skip for now",
  skipNote,
  secondary,
}: {
  primary: ReactNode;
  onBack?: () => void;
  onSkip?: () => void;
  skipLabel?: string;
  /** What skipping costs, in one line under the buttons. */
  skipNote?: string | undefined;
  /** Anything else that sits with Back and Skip, such as a link. */
  secondary?: ReactNode;
}) {
  return (
    <div className="sticky bottom-0 isolate z-10 flex flex-col gap-3 border-t border-line bg-sheet py-3">
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2 max-sm:justify-between">
          {onBack ? (
            <Button variant="ghost" onClick={onBack}>
              Back
            </Button>
          ) : null}
          {onSkip ? (
            <Button variant="ghost" onClick={onSkip}>
              {skipLabel}
            </Button>
          ) : null}
          {secondary}
        </div>
        <div className="flex shrink-0 flex-col sm:flex-row [&>*]:max-sm:w-full">{primary}</div>
      </div>
      {onSkip && skipNote ? <p className="text-micro text-ink-subtle">{skipNote}</p> : null}
    </div>
  );
}
