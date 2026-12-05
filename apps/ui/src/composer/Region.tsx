import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { fold, m, useDisclosureTransition } from "../motion";
import "./composer.css";

/**
 * The composer's phone form (design.md § Components → Composer, "Phone
 * form"). The same breakpoint Tailwind's `sm` uses, the `max-sm:` / `sm:`
 * variants in the composer's markup and this query must agree, so the query
 * is written in the same unit (40rem) and nowhere else. Just under 40rem
 * rather than a range query, so an older WebKit that lacks range syntax still
 * parses it.
 */
export const PHONE_COMPOSER_QUERY = "(max-width: 39.999rem)";

const readPhone = (): boolean =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia(PHONE_COMPOSER_QUERY).matches;

/**
 * True while the composer is in its phone form. Only the pieces that must
 * MOUNT differently read it (the collapsed activity strip); everything else
 * switches with `max-sm:` / `sm:` classes so crossing the breakpoint never
 * remounts the input or its controls.
 */
export const usePhoneComposer = (): boolean => {
  const [phone, setPhone] = useState(readPhone);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const query = window.matchMedia(PHONE_COMPOSER_QUERY);
    const onChange = () => setPhone(query.matches);
    onChange();
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return phone;
};

/** What the phone's one status strip is handed by the region that owns it. */
export type ComposerStripControl = {
  expanded: boolean;
  onToggle: () => void;
  /** id of the stack the strip discloses, for aria-controls. */
  controlsId: string;
};

/**
 * Stable composer frame shared by activity readouts and editable controls.
 * Activity stays first in the DOM and visually attaches to the input without
 * becoming part of the editable surface or a noisy aggregate live region.
 *
 * Daylight: one floating sheet pill with a single hairline; focus adds the
 * splash ring (index.css `.composer-region`). Activity (alarms, to-do, working
 * dock, voice) stacks above the input as tonal strips inside the same frame.
 * On a phone the whole stack collapses behind ONE status strip (`strip`, built
 * by the caller from the control handed to it) that folds the stack open to
 * at most ~40% of the viewport. The stack stays mounted while folded, so a
 * countdown, a disclosure or a phrase in it never restarts on expand.
 */
export const ComposerRegion = ({
  activity,
  pinnedActivity,
  foldable = true,
  strip,
  phone = false,
  embedded = false,
  attachments,
  notice,
  overlay,
  children,
}: {
  activity?: ReactNode;
  /**
   * Activity that is never folded away, the live voice HUD, whose controls
   * ARE the session. Rendered after the strip on a phone, last elsewhere.
   */
  pinnedActivity?: ReactNode;
  /** Whether `activity` currently holds anything worth a strip. */
  foldable?: boolean;
  /** Phone only: the collapsed stand-in for the whole activity stack. */
  strip?: (control: ComposerStripControl) => ReactNode;
  /** Phone form (usePhoneComposer). Server renders and tests see desktop. */
  phone?: boolean;
  /** Embedded flush inside a host surface (New Job launch sheet) instead of a floating bordered dock. */
  embedded?: boolean;
  attachments?: ReactNode;
  /** A refused-send line for the phone form, above its one-row input. */
  notice?: ReactNode;
  overlay?: ReactNode;
  children: ReactNode;
}) => {
  const [expanded, setExpanded] = useState(false);
  const stackId = useId();
  const disclosure = useDisclosureTransition();
  const collapsible = phone && Boolean(strip) && Boolean(activity) && foldable;
  const hasActivity = Boolean(activity) && foldable;
  // Nothing left to disclose (the run ended and the docks emptied): the next
  // activity starts folded again rather than springing open.
  useEffect(() => {
    if (!hasActivity) setExpanded(false);
  }, [hasActivity]);

  return (
    <section
      aria-label="Message composer"
      className={
        embedded
          ? "@container/composer relative isolate w-full min-w-0 bg-transparent"
          : "composer-region @container/composer relative isolate w-full min-w-0 rounded-lg bg-sheet"
      }
    >
      {overlay}
      {activity || pinnedActivity ? (
        collapsible ? (
          <div className="composer-activity-stack flex flex-col px-2 pt-2">
            {strip?.({
              expanded,
              onToggle: () => setExpanded((open) => !open),
              controlsId: stackId,
            })}
            {pinnedActivity ? (
              <div className="flex flex-col gap-2 pt-2 empty:hidden">{pinnedActivity}</div>
            ) : null}
            <m.div
              id={stackId}
              role="group"
              aria-label="Agent activity"
              initial={false}
              animate={expanded ? "open" : "closed"}
              variants={fold}
              transition={disclosure}
              aria-hidden={!expanded || undefined}
              inert={!expanded ? true : undefined}
              className="overflow-hidden"
            >
              <div className="flex max-h-[40dvh] flex-col gap-2 overflow-y-auto overscroll-contain pt-2">
                {activity}
              </div>
            </m.div>
          </div>
        ) : (
          // `empty:hidden`, not the old `.composer-activity-stack:empty` CSS:
          // that rule sat in the components layer and always lost to `flex`,
          // so a stack whose docks all rendered nothing (to-dos the dock
          // doesn't show, voice mode between turns) still drew its pt-2 and
          // left the composer with more space above the input than below.
          // biome-ignore lint/a11y/useSemanticElements: a labelled region of status, not a form group
          <div
            className="composer-activity-stack flex flex-col gap-2 px-2 pt-2 empty:hidden"
            role="group"
            aria-label="Agent activity"
          >
            {activity}
            {pinnedActivity}
          </div>
        )
      ) : null}
      {attachments ? (
        // biome-ignore lint/a11y/useSemanticElements: the pending message content is a labelled group of chips, not a form group
        <div
          role="group"
          // A touch tablet spaces pastes from images by 24px: an image's
          // corner badge has a 44px hit box that reaches 20px above its thumb.
          className="composer-attachment-stack flex flex-col gap-2 px-3 pt-3 max-sm:flex-row max-sm:flex-nowrap max-sm:items-start max-sm:overflow-x-auto max-sm:pb-1 max-sm:[scrollbar-width:none] sm:pointer-coarse:gap-6"
          aria-label="Pending message content"
        >
          {attachments}
        </div>
      ) : null}
      {notice}
      <div className="composer-input-surface relative overflow-visible rounded-[inherit]">{children}</div>
    </section>
  );
};

/**
 * The phone's one-line summary of everything the activity stack holds ,
 * agent · phase · elapsed · counts · warning, plus a trailing action (Stop)
 * that stays its own button, never nested inside the disclosure.
 * `tone="engine"` is the working dock's deep indigo (design.md: the one deep
 * surface); `quiet` is the well strip shown when no run is in flight.
 */
export const ComposerStatusStrip = ({
  control,
  lead,
  title,
  status,
  meta,
  trailing,
  tone,
  label,
}: {
  control: ComposerStripControl;
  lead?: ReactNode;
  title: ReactNode;
  status?: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  tone: "engine" | "quiet";
  /** Accessible name for the disclosure button. */
  label: string;
}) => {
  const engine = tone === "engine";
  return (
    <div
      className={`composer-status-strip flex h-11 min-w-0 shrink-0 items-center gap-1 rounded-md pr-1 ${
        engine ? "engine-dock text-[oklch(96%_0.012_255)]" : "bg-well text-ink"
      }`}
    >
      <button
        type="button"
        onClick={control.onToggle}
        aria-expanded={control.expanded}
        aria-controls={control.controlsId}
        aria-label={label}
        title={control.expanded ? "Hide details" : "Show details"}
        className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md pl-2 text-left text-ui"
      >
        {lead}
        <span className="min-w-0 flex-1 truncate">
          <span className="font-semibold">{title}</span>
          {status ? (
            <>
              <span aria-hidden> · </span>
              <span className={engine ? "text-[oklch(84%_0.09_180)]" : "text-ink-muted"}>{status}</span>
            </>
          ) : null}
        </span>
        {meta}
        <svg
          viewBox="0 0 20 20"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
          className={`h-4 w-4 shrink-0 transition-transform duration-[240ms] ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none ${
            control.expanded ? "rotate-180" : ""
          } ${engine ? "text-[oklch(82%_0.035_270)]" : "text-ink-muted"}`}
        >
          <path d="M5.5 8 10 12.5 14.5 8" />
        </svg>
      </button>
      {trailing}
    </div>
  );
};

/**
 * The phone composer's options sheet: attach, voice, skills, report, tool
 * switches, model, permissions and scope, everything the one-row input has
 * no room for. A bottom sheet (design.md § Popovers: "a dialog becomes a
 * bottom sheet") that slides 24px and fades; it never bounces.
 *
 * It stays MOUNTED once opened, only hidden, so a dialog one of its controls
 * opened (the model picker, the scope dialog, both portal themselves above
 * it) survives the sheet stepping aside. It closes on the scrim, on Escape
 * (unless a popover inside it already handled that Escape), and when a tile
 * hands off to another surface; focus returns to the ＋ that opened it.
 */
export const ComposerOptionsSheet = ({
  open,
  onClose,
  returnFocusRef,
  children,
}: {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) => {
  const [mounted, setMounted] = useState(open);
  const panelRef = useRef<HTMLDivElement>(null);
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);
  useEffect(() => {
    if (open) {
      panelRef.current?.focus({ preventScroll: true });
    } else if (wasOpen.current) {
      // Only take focus back if it is still ours: a tile that handed off to a
      // dialog (the model picker, scope) has already moved it there.
      const active = document.activeElement;
      if (!active || active === document.body || panelRef.current?.contains(active)) {
        returnFocusRef?.current?.focus({ preventScroll: true });
      }
    }
    wasOpen.current = open;
  }, [open, returnFocusRef]);
  useEffect(() => {
    if (!open) return;
    // On window, so it runs AFTER a popover's own document-level Escape
    // handler, which marks the event handled, and the sheet stays put.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!mounted || typeof document === "undefined") return null;
  return createPortal(
    <div className="composer-sheet-layer" data-open={open}>
      <div className="composer-sheet-scrim" onClick={onClose} aria-hidden />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Composer options"
        tabIndex={-1}
        aria-hidden={!open || undefined}
        inert={!open ? true : undefined}
        className="composer-sheet focus:outline-none"
      >
        <div className="mx-auto mb-3 mt-1 h-1 w-9 rounded-full bg-line" aria-hidden />
        {children}
      </div>
    </div>,
    document.body,
  );
};
