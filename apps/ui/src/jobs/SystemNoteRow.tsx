import {
  AdjustmentsHorizontalIcon,
  ChatBubbleLeftEllipsisIcon,
  ClockIcon,
  InformationCircleIcon,
  UserCircleIcon,
} from "@heroicons/react/24/outline";
import { Time } from "../design/time";
import { GithubMark } from "../people/GithubAccountCard";
import { STEP_GLYPH, STEP_TONE } from "./ToolCalls";
import type { Item } from "./transcript";

export function SystemNoteRow({
  part,
  helperLink,
}: {
  part: Extract<Item, { type: "systemNote" }>;
  helperLink?: { href: string; open: () => void } | undefined;
}) {
  const { note, count } = part;
  const activity = note.kind === "director.events";
  const Icon = note.kind.startsWith("account.")
    ? UserCircleIcon
    : note.kind.startsWith("helper.")
      ? ChatBubbleLeftEllipsisIcon
      : note.kind.startsWith("usage.")
        ? ClockIcon
        : note.kind.startsWith("permission.")
          ? AdjustmentsHorizontalIcon
          : InformationCircleIcon;
  const text = count > 1 ? `${note.summary} (${count} updates)` : note.summary;
  return (
    <div className="py-1 text-ui text-ink-muted" role="status" aria-live="polite" aria-atomic="true">
      <div className="flex items-center gap-2">
        <span aria-hidden="true" className={`${STEP_GLYPH} ${STEP_TONE.neutral}`}>
          {note.kind === "github.changed" ? (
            <GithubMark className="size-3.5" />
          ) : (
            <Icon className="size-3.5" />
          )}
        </span>
        <div className="relative min-w-0 flex-1">
          <div className="flex items-center gap-2 pr-5 sm:pr-16">
            <span
              className={
                activity
                  ? "min-w-0 line-clamp-2 font-medium text-ink [overflow-wrap:anywhere]"
                  : "min-w-0 truncate"
              }
              title={text}
            >
              {text}
            </span>
            <Time iso={part.at} className="hidden shrink-0 sm:inline" />
            <time
              dateTime={part.at}
              title={new Date(part.at).toLocaleString()}
              className="shrink-0 font-mono text-micro text-ink-subtle sm:hidden"
            >
              {new Date(part.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
            </time>
            {helperLink ? (
              <a
                className="shrink-0 hover:underline"
                href={helperLink.href}
                onClick={(event) => {
                  event.preventDefault();
                  helperLink.open();
                }}
              >
                Open helper
              </a>
            ) : null}
          </div>
          <details className="text-micro">
            <summary className="absolute right-0 top-0 cursor-pointer">
              <span className="max-sm:sr-only">Details</span>
            </summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap">
              {note.details ?? note.agentText}
            </pre>
          </details>
        </div>
      </div>
    </div>
  );
}
