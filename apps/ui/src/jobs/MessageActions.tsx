import type { ReactNode } from "react";
import type { Rating } from "./transcript";

/**
 * What the per-message actions can do, handed to the transcript by the job page (jobs.md section 5b). Copy is
 * the browser's; the rest are the job tools `jobs.edit`, `jobs.retry`, `jobs.deleteMessage`, `jobs.fork` and
 * `jobs.feedback`. Events are never edited: an edit, retry or delete continues the job from an earlier point and
 * the transcript drops what that superseded.
 */
export interface MessageActions {
  spaceId: string;
  /** The person looking, to pick their own rating out of the feedback. */
  personId: string;
  /** The person may act in this space (send messages), so may change the conversation. */
  canAct: boolean;
  /**
   * Why edit, retry, delete and fork aren't offered: the harness can't continue from an earlier point
   * (`capabilities.rewind`). Null when it can. Shown as the one tooltip on a quiet, disabled history control.
   */
  rewindBlocked: string | null;
  /** Why they can't be used right now (a turn is running, the job is archived), or null. */
  busyReason: string | null;
  edit(messageId: string, message: { text: string; attachments: readonly Attachment[] }): Promise<void>;
  retry(messageId: string): Promise<void>;
  remove(messageId: string): Promise<void>;
  fork(messageId: string): Promise<void>;
  rate(messageId: string, rating: Rating | "none"): Promise<void>;
}

interface Attachment {
  name: string;
  mime: string;
  bytes: number;
  path: string;
}

/** Message-level actions surface on hover and focus, and are always shown on touch. */
export const REVEAL =
  "opacity-0 transition-opacity duration-100 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100";

const BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-ink-subtle transition-[color,opacity,background-color] duration-100 hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-primary coarse:size-11";

/**
 * A history action. When it can't be used it stays in place, dimmed and `aria-disabled` (not `disabled`, so it
 * still takes focus and its reason shows as the tooltip).
 */
export function HistoryButton({
  label,
  reason,
  onClick,
  pressed,
  children,
}: {
  label: string;
  /** Why it's unavailable, or undefined when it can be used. */
  reason?: string | null | undefined;
  onClick?: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  const blocked = Boolean(reason);
  return (
    <button
      type="button"
      title={reason ?? label}
      aria-label={label}
      aria-disabled={blocked || undefined}
      aria-pressed={pressed}
      onClick={() => {
        if (!blocked) onClick?.();
      }}
      className={`${BUTTON} ${blocked ? "cursor-default opacity-40 hover:bg-transparent hover:text-ink-subtle" : ""} ${pressed ? "text-ink" : ""}`}
    >
      {children}
    </button>
  );
}
