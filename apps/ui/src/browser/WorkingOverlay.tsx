import { SparklesIcon } from "@heroicons/react/24/outline";
import type { ReactNode } from "react";
import { AnimatePresence, m, springs, useReducedMotion } from "../motion";

/**
 * The status row under the live picture (v1's working overlay). It keeps its height whether or not the
 * agent is working, so the picture never moves; the "Working" pill fades in over it while a job's
 * browser tool call runs. `children` is the quiet left lane, `trailing` the right one (who is watching,
 * who has control, Take control). When the row is too narrow to centre the pill between both lanes,
 * the pill moves to the start so it never covers the control.
 */
export function WorkingOverlay({
  visible,
  children,
  trailing,
}: {
  visible: boolean;
  children?: ReactNode;
  trailing?: ReactNode;
}) {
  const reduced = useReducedMotion();
  return (
    <div
      data-browser-working-status=""
      className="@container relative h-11 shrink-0 overflow-hidden bg-sheet"
    >
      <AnimatePresence initial={false}>
        {visible ? (
          <m.div
            key="browser-working"
            className={`pointer-events-none absolute inset-0 flex items-center overflow-hidden ${
              trailing ? "justify-start pl-3 @xl:justify-center @xl:pl-0" : "justify-center"
            }`}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.16 }}
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <m.div
              className="relative z-10 inline-flex min-h-8 max-w-full items-center gap-2 overflow-hidden rounded-full bg-primary px-3 py-1 text-ui font-semibold text-primary-content"
              initial={reduced ? false : { opacity: 0, scale: 0.92, y: 6 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -3 }}
              transition={springs.card}
            >
              <m.span
                aria-hidden="true"
                className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary-content/15"
                animate={reduced ? undefined : { rotate: [0, 10, -8, 0], scale: [1, 1.12, 1, 1] }}
                transition={
                  reduced ? undefined : { duration: 1.8, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }
                }
              >
                <SparklesIcon className="size-4" />
              </m.span>
              <span aria-hidden="true" className="truncate">
                Working
              </span>
              <span className="sr-only">The agent is working in the browser</span>
            </m.div>
          </m.div>
        ) : null}
      </AnimatePresence>
      <div
        className={`absolute inset-y-0 left-0 flex min-w-0 items-center pl-3 ${trailing ? "max-w-[40%]" : "max-w-[55%]"}`}
      >
        {children}
      </div>
      {trailing ? (
        <div
          data-browser-status-trailing=""
          className="absolute inset-y-0 right-0 flex min-w-0 max-w-[75%] items-center justify-end pr-2 @xl:max-w-[50%]"
        >
          {trailing}
        </div>
      ) : null}
    </div>
  );
}
