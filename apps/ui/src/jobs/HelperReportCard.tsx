import {
  ChatBubbleLeftEllipsisIcon,
  CheckIcon,
  PauseIcon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import type { HelperEventKind, HelperReport } from "@turnpanel/api";
import { type ComponentType, type SVGProps, useState } from "react";
import { Time } from "../design/time";
import { MessageMarkdown } from "./markdown";
import { Caret, STEP_GLYPH, STEP_TONE } from "./ToolCalls";

const LOOK: Record<
  HelperEventKind,
  { icon: ComponentType<SVGProps<SVGSVGElement>>; tone: string; word: string }
> = {
  completed: { icon: CheckIcon, tone: STEP_TONE.done, word: "finished" },
  failed: { icon: XMarkIcon, tone: STEP_TONE.failed, word: "failed" },
  stopped: { icon: StopIcon, tone: STEP_TONE.neutral, word: "stopped" },
  needs_input: {
    icon: ChatBubbleLeftEllipsisIcon,
    tone: "bg-warning/15 text-warning-ink",
    word: "needs input",
  },
  paused: { icon: PauseIcon, tone: "bg-warning/15 text-warning-ink", word: "is paused" },
  progress: { icon: ChatBubbleLeftEllipsisIcon, tone: STEP_TONE.running, word: "reported progress" },
};

/**
 * What a helper this job started reported (jobs.md section 3, "Helpers report back"), drawn like a tool call's row:
 * the state in a small tile, the helper's name linking to its job, and its harness and model. A finished helper's
 * answer opens under it; any other report says why in a quiet line. The message its harness was given for this is
 * TurnPanel's and is not shown.
 */
export function HelperReportCard({
  report,
  link,
  harnessLabel,
  at,
}: {
  report: HelperReport;
  /** The helper's job, where the transcript can link to jobs. */
  link?: { href: string; open: () => void } | undefined;
  harnessLabel: string;
  at?: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const look = LOOK[report.event];
  const Icon = look.icon;
  const answer = report.event === "completed" ? report.result?.trim() : undefined;
  const on = [harnessLabel, report.model].filter(Boolean).join(" · ");
  const head = (
    <>
      <span aria-hidden="true" className={`${STEP_GLYPH} ${look.tone}`}>
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 truncate">
        Helper{" "}
        {link ? (
          <a
            href={link.href}
            className="font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-splash"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              link.open();
            }}
          >
            {report.title}
          </a>
        ) : (
          <span className="font-medium text-ink">{report.title}</span>
        )}{" "}
        {look.word}
      </span>
      {at ? <Time iso={at} /> : null}
      {on ? <span className="shrink-0 truncate text-micro text-ink-subtle max-sm:hidden">{on}</span> : null}
    </>
  );
  return (
    <div
      className="py-1 text-ui text-ink-muted coarse:py-3"
      data-helper-report={report.jobId}
      role="status"
      aria-live="polite"
    >
      {answer ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="group/helper flex w-full min-w-0 items-center gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-splash"
        >
          {head}
          <span className="sr-only">{open ? "Hide its answer" : "Show its answer"}</span>
          <Caret open={open} group="group-hover/helper:opacity-100 group-focus-visible/helper:opacity-100" />
        </button>
      ) : (
        <p className="flex min-w-0 items-center gap-2">{head}</p>
      )}
      {answer && open ? (
        <div className="mt-1 ml-7 rounded-md bg-well px-3 py-2 text-ink">
          <MessageMarkdown>{answer}</MessageMarkdown>
          {report.resultCut ? (
            <p className="mt-1 text-micro text-ink-subtle">
              The answer was cut here. Open the helper for all of it.
            </p>
          ) : null}
        </div>
      ) : null}
      {!answer && report.summary ? (
        <p className="ml-7 text-micro text-ink-subtle [overflow-wrap:anywhere]">{report.summary}</p>
      ) : null}
    </div>
  );
}
