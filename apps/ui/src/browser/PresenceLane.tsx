import { EyeIcon, HandRaisedIcon } from "@heroicons/react/24/outline";
import { Button } from "../design/button";
import type { BrowserLive } from "./useBrowserLive";

/**
 * Shared control, as one viewer sees it (v1's presence lane): how many people are watching, who has
 * control, and the one action this viewer has: Take control, or Give back. The status line is a polite
 * live region, so control moving is announced without taking focus. With `compact` only the action
 * shows (the small floating card).
 */
export function PresenceLane({
  live,
  controllerName,
  compact = false,
}: {
  live: BrowserLive;
  controllerName?: string | undefined;
  compact?: boolean;
}) {
  const { state, mine, someoneElse, send } = live;
  if (state?.status !== "running") return null;
  const viewers = state.viewers ?? 1;
  const status = mine
    ? "You have control"
    : someoneElse
      ? `${controllerName ?? "Someone else"} has control`
      : state.canControl
        ? "No one has control"
        : "";
  const canTake = !mine && !someoneElse && state.canControl;
  return (
    <div
      data-browser-presence={mine ? "you" : someoneElse ? "other" : "none"}
      className="flex min-w-0 items-center gap-2"
    >
      {viewers > 1 && !compact ? (
        <span
          className="inline-flex shrink-0 items-center gap-1 font-mono text-micro text-ink-muted tabular-nums"
          title={`${viewers} people watching`}
        >
          <EyeIcon className="size-4" aria-hidden="true" />
          <span aria-hidden="true">{viewers}</span>
          <span className="sr-only">{viewers} people watching</span>
        </span>
      ) : null}
      {status ? (
        <span
          role="status"
          aria-live="polite"
          aria-atomic="true"
          title={status}
          className={`min-w-0 truncate text-micro ${mine || someoneElse ? "text-ink" : "text-ink-muted"} ${compact ? "sr-only" : ""}`}
        >
          {status}
        </span>
      ) : null}
      {mine ? (
        <Button size="sm" variant="primary" className="shrink-0" onClick={() => send({ type: "give_back" })}>
          Give back
        </Button>
      ) : canTake ? (
        <Button
          size="sm"
          variant={state.handoff ? "primary" : "tonal"}
          className="shrink-0"
          onClick={() => send({ type: "take" })}
        >
          {compact ? <HandRaisedIcon aria-hidden="true" className="size-4" /> : null}
          {compact ? <span className="sr-only">Take control</span> : "Take control"}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A job is waiting for a person in the browser (browser.md section 3, handoff): the reason, who can use a
 * sign-in made here, and, for the person in control, the way to say the site refuses.
 */
export function HandoffStrip({ live, spaceName }: { live: BrowserLive; spaceName: string }) {
  const handoff = live.state?.handoff;
  if (!handoff) return null;
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-2 bg-[color-mix(in_oklab,var(--color-warning)_12%,var(--color-sheet))] px-3 py-2"
    >
      <HandRaisedIcon className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <span className="min-w-0 grow text-ui text-ink">
        <span className="font-medium">{handoff.reason}</span>{" "}
        <span className="text-ink-muted">
          {handoff.site ? `${handoff.site}: ` : ""}Everyone in {spaceName} will be able to use a sign-in made
          here.
        </span>
      </span>
      {live.mine ? (
        <Button size="sm" variant="ghost" onClick={() => live.send({ type: "signin_unavailable" })}>
          This site won't let me sign in
        </Button>
      ) : null}
    </div>
  );
}
