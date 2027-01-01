import {
  ChatBubbleLeftEllipsisIcon,
  CheckCircleIcon,
  ClockIcon,
  NoSymbolIcon,
  QuestionMarkCircleIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import type { ApprovalOption } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { Button, field } from "../design/button";
import { Outcome } from "../design/kit";
import { cleanApprovalTitle, QuietLine } from "./QuietLine";
import type { Item } from "./transcript";

type Approval = Extract<Item, { type: "approval" }>;
type Question = Extract<Item, { type: "question" }>;

export interface Responder {
  respond(input: {
    requestId: string;
    optionId?: string;
    answer?: string;
    /** An MCP elicitation's answer, with the form's content when accepting one. */
    action?: "accept" | "decline" | "cancel";
    content?: Record<string, unknown>;
  }): Promise<unknown>;
  /** Whether this person may answer: the job's owner alone (a space admin for a job that runs as the space); `forPerson` narrows it to one person. */
  mayAnswer(forPerson?: { id: string }): boolean;
  personId: string;
  /** Where the permission mode can be changed, for the settings link. */
  settingsHref?: string;
  /** Who it is waiting for when this person may not answer: "Sam", or "a space admin" for a job that runs as the space. */
  waitingFor?: string;
}

/** The one tinted card in a transcript: it needs a person. Champagne-Peach glass border and specular top highlight. */
export const CARD = "prism-approval flex min-w-0 flex-col gap-3 rounded-md p-4";

export const isReject = (o: ApprovalOption) => o.kind === "reject_once" || o.kind === "reject_always";

/** The icon of a decision: allowed once, allowed always, denied, or settled without a person. */
function decisionIcon(
  kind: ApprovalOption["kind"] | undefined,
  by: { id: string } | "timeout" | "cancelled",
) {
  if (by === "timeout") return ClockIcon;
  if (by === "cancelled" || kind === undefined) return NoSymbolIcon;
  if (kind === "allow_always") return ShieldCheckIcon;
  if (kind === "allow_once") return CheckCircleIcon;
  return NoSymbolIcon;
}

/** "You", or a plain word for someone else; names aren't in the event, only ids. */
export function whoWords(by: { id: string } | "timeout" | "cancelled", personId: string): string {
  if (by === "timeout") return "after the time limit";
  if (by === "cancelled") return "because the turn was cancelled";
  return by.id === personId ? "by you" : "by a teammate";
}

/**
 * The only tinted card in a transcript, because it needs a person (design.md): a warm tint with a 3px warning
 * edge, the command in a mono well, then Deny, Allow, "Allow for this job" and the settings link. Options are
 * the harness's own; a harness that offers no "always" option shows none.
 */
export function ApprovalCard({ item, responder }: { item: Approval; responder: Responder }) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);

  if (item.resolved) {
    const option = item.options.find((o) => o.id === item.resolved?.optionId);
    return (
      <QuietLine
        icon={decisionIcon(option?.kind, item.resolved.by)}
        tone={
          item.resolved.by === "timeout" || item.resolved.by === "cancelled"
            ? "neutral"
            : option?.kind === "allow_once" || option?.kind === "allow_always"
              ? "done"
              : "failed"
        }
      >
        {item.resolved.director ? (
          <>
            {cleanApprovalTitle(item.title)}: {option?.label ?? "answered"} by Director.{" "}
            {item.resolved.director.reason}
          </>
        ) : item.resolved.auto ? (
          <>{cleanApprovalTitle(item.title)}: auto-allowed by the job's permission mode.</>
        ) : (
          <>
            {cleanApprovalTitle(item.title)}: {option?.label ?? "answered"}{" "}
            {whoWords(item.resolved.by, responder.personId)}
            {item.resolved.feedback ? `, saying "${item.resolved.feedback}"` : ""}.
          </>
        )}
      </QuietLine>
    );
  }

  const may = responder.mayAnswer(item.forPerson);
  // The command or arguments a harness gave apart (ticket #80), else its detail as before.
  const code = item.command ?? item.arguments ?? item.detail;
  const reject = item.options.filter(isReject);
  const once = item.options.filter((o) => o.kind === "allow_once");
  const always = item.options.filter((o) => o.kind === "allow_always");

  const answer = async (option: ApprovalOption) => {
    setPending(option.id);
    setError(null);
    try {
      await responder.respond({ requestId: item.approvalId, optionId: option.id });
    } catch (e) {
      setError(e instanceof Error ? e : new Error("The answer didn't go through. Try again."));
    } finally {
      setPending(null);
    }
  };

  return (
    <section
      aria-label={`Needs your answer: ${cleanApprovalTitle(item.title)}`}
      data-needs-answer
      className={CARD}
    >
      <h4 className="flex items-center gap-2 text-ui font-semibold text-warning-ink">
        <ShieldExclamationIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 [overflow-wrap:anywhere]">{cleanApprovalTitle(item.title)}</span>
      </h4>
      {code ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-frame p-3 font-mono text-ui">
          {code}
        </pre>
      ) : null}
      {item.cwd || item.path ? (
        <p className="font-mono text-micro text-ink-muted [overflow-wrap:anywhere]">
          {item.cwd ? `In ${item.cwd}` : item.path}
        </p>
      ) : null}
      {code !== item.detail && item.detail ? (
        <p className="whitespace-pre-wrap text-ui text-ink-muted [overflow-wrap:anywhere]">{item.detail}</p>
      ) : null}
      {item.forPerson && item.forPerson.id !== responder.personId ? (
        <p className="text-ui text-ink-muted">
          This one involves another person's own sign-in, so only they can answer it.
        </p>
      ) : null}
      {may ? (
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
          {reject.slice(0, 1).map((o) => (
            <Button key={o.id} variant="neutral" disabled={pending !== null} onClick={() => void answer(o)}>
              {o.label}
            </Button>
          ))}
          {once.map((o) => (
            <Button
              key={o.id}
              variant="primary"
              className="prism-btn-warm"
              disabled={pending !== null}
              onClick={() => void answer(o)}
            >
              {o.label}
            </Button>
          ))}
          {always.map((o) => (
            <Button key={o.id} variant="neutral" disabled={pending !== null} onClick={() => void answer(o)}>
              {o.label}
            </Button>
          ))}
          {reject.slice(1).map((o) => (
            <Button key={o.id} variant="ghost" disabled={pending !== null} onClick={() => void answer(o)}>
              {o.label}
            </Button>
          ))}
          {responder.settingsHref ? (
            <Link
              to={responder.settingsHref}
              className="inline-flex h-10 items-center justify-center rounded-sm px-4 text-ui text-ink-muted hover:bg-wash hover:text-ink"
            >
              Permission settings
            </Link>
          ) : null}
        </div>
      ) : (
        <p className="text-ui text-ink-muted">
          Waiting for {responder.waitingFor ?? "the job's owner"} to answer.
        </p>
      )}
      {error ? <Outcome error={error} /> : null}
    </section>
  );
}

/** A question from the harness: its choices as buttons, and a text box when free text is allowed. */
export function QuestionCard({ item, responder }: { item: Question; responder: Responder }) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  if (item.resolved?.declined && item.resolved.by !== "cancelled") {
    const who = item.resolved.by.id === responder.personId ? "You" : "A teammate";
    return (
      <QuietLine icon={ChatBubbleLeftEllipsisIcon}>
        {item.text} {who} replied in the chat instead.
      </QuietLine>
    );
  }
  if (item.resolved?.director) {
    return (
      <QuietLine icon={ChatBubbleLeftEllipsisIcon}>
        {item.text} Answered by Director: {item.resolved.answer}. {item.resolved.director.reason}
      </QuietLine>
    );
  }
  if (item.resolved) {
    return (
      <QuietLine icon={ChatBubbleLeftEllipsisIcon}>
        {item.text} Answered {whoWords(item.resolved.by, responder.personId)}: {item.resolved.answer}
      </QuietLine>
    );
  }
  const may = responder.mayAnswer();
  const answer = async (value: string) => {
    setPending(true);
    setError(null);
    try {
      await responder.respond({ requestId: item.questionId, answer: value });
    } catch (e) {
      setError(e instanceof Error ? e : new Error("The answer didn't go through. Try again."));
    } finally {
      setPending(false);
    }
  };
  return (
    <section aria-label={`Question: ${item.text}`} data-needs-answer className={CARD}>
      <h4 className="flex items-center gap-2 text-ui font-semibold text-warning-ink">
        <QuestionMarkCircleIcon aria-hidden="true" className="size-4 shrink-0" />
        Question
      </h4>
      <p className="text-body [overflow-wrap:anywhere]">{item.text}</p>
      {may ? (
        <>
          {item.choices?.length ? (
            <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
              {item.choices.map((c) => (
                <Button key={c} variant="tonal" disabled={pending} onClick={() => void answer(c)}>
                  {c}
                </Button>
              ))}
            </div>
          ) : null}
          {item.allowFreeText ? (
            <form
              className="flex flex-col gap-2 sm:flex-row"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim()) void answer(text.trim());
              }}
            >
              <input
                aria-label="Your answer"
                placeholder="Or type an answer"
                className={field}
                value={text}
                onChange={(e) => setText(e.target.value)}
                autoComplete="off"
              />
              <Button type="submit" variant="primary" disabled={pending || !text.trim()}>
                Answer
              </Button>
            </form>
          ) : null}
        </>
      ) : (
        <p className="text-ui text-ink-muted">
          Waiting for {responder.waitingFor ?? "the job's owner"} to answer.
        </p>
      )}
      {error ? <Outcome error={error} /> : null}
    </section>
  );
}
