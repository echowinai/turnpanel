import {
  AdjustmentsHorizontalIcon,
  ArchiveBoxArrowDownIcon,
  ArrowPathIcon,
  ArrowsRightLeftIcon,
  ArrowUturnLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ClipboardDocumentIcon,
  ClockIcon,
  CubeIcon,
  ExclamationTriangleIcon,
  HandThumbDownIcon,
  HandThumbUpIcon,
  InformationCircleIcon,
  LightBulbIcon,
  PaperAirplaneIcon,
  PencilSquareIcon,
  ShareIcon,
  StopCircleIcon,
  TrashIcon,
  XCircleIcon,
} from "@heroicons/react/24/outline";
import { type ActorRef, directorToolSummary, providerFailureMessage } from "@turnpanel/api";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ALWAYS_ALLOW_WARNING } from "../composer/always-allow";
import { PersonAvatar } from "../design/avatar";
import { Button } from "../design/button";
import { writeClipboard } from "../design/clipboard";
import { isLowSpecDevice } from "../design/device";
import { formatDateTime } from "../design/format";
import { Callout, ConfirmDialog } from "../design/kit";
import { Time } from "../design/time";
import { useVisibleNow } from "../design/visibility";
import { m, rise } from "../motion";
import { Surface, type SurfaceHost } from "../surfaces";
import { ApprovalCard, QuestionCard, type Responder } from "./Approvals";
import { BackgroundWait } from "./BackgroundWait";
import type { BackgroundItem } from "./background";
import { ElicitationCard } from "./Elicitation";
import { between, formatDuration, formatMessageTimestamp } from "./format";
import { HelperReportCard } from "./HelperReportCard";
import { JobOrbit } from "./JobOrbit";
import { HistoryButton, type MessageActions, REVEAL } from "./MessageActions";
import { CopyButton, MessageMarkdown } from "./markdown";
import { Prose } from "./prose";
import { QuietLine } from "./QuietLine";
import { RequestCard, type RequestHost } from "./RequestCard";
import { isPendingForYou, PendingLine } from "./RequestPanel";
import { SentAttachments } from "./SentAttachments";
import { SystemNoteRow } from "./SystemNoteRow";
import { localUsageNotice, statusLook } from "./status";
import { ThinkingIndicator } from "./ThinkingIndicator";
import {
  Caret,
  CategoryGlyph,
  LoadWholeContext,
  opensByDefault,
  RUN_COLUMN,
  STEP_GLYPH,
  STEP_TONE,
  stepTitle,
  ToolGroupRow,
  ToolRow,
} from "./ToolCalls";
import {
  type Block,
  callsOf,
  foldSteps,
  groupItems,
  type Item,
  type PlanEntry,
  type Rating,
  type RunPart,
  type Snapshot,
  type Step,
  stepCategory,
  type ToolCall,
  type TranscriptStore,
  type TurnStats,
} from "./transcript";
import { type ThreadHistory, useStreamedText } from "./useJobTranscript";
import { useRowWindow } from "./useRowWindow";

export interface TranscriptContext {
  store: TranscriptStore;
  /** When set, assistant prose fills the wider chat column instead of clamping at 72ch. */
  wide?: boolean | undefined;
  /** The agent's name above its replies: the job's harness now. */
  harnessLabel: string;
  modelSettings?: string | null;
  /** Any harness's name by id, for replies written before the job switched harness. */
  labelOf?: ((harnessId: string) => string) | undefined;
  /**
   * Runs with no message from a person between them read as one reply: one header, a time where each later run
   * began, and one footer at the end (Director's chat, director.md section 11).
   */
  mergeRuns?: boolean | undefined;
  /**
   * The job's turn runs, as the page and the sidebar read it: its turn events, or a status the job only has while a
   * turn runs (ticket #61). Without it, the turn events alone.
   */
  turnActive?: boolean | undefined;
  responder: Responder;
  /** Deciding an app install or an automation's consent that a call in this job asked for (job-events.md, "Requests"). */
  requestHost: RequestHost;
  /**
   * The answers this person can give are pinned above the composer (ticket #48): the chat then keeps only a quiet
   * line for each one waiting, not a second card. Off where nothing is pinned (a read-only embed, a test).
   */
  answersPinned?: boolean | undefined;
  /** For inline tags in assistant text. */
  host: SurfaceHost;
  /** For one `ui.show` surface: its outcomes are recorded against its id. */
  surfaceHost(surfaceId: string): SurfaceHost;
  archived: boolean;
  actions: MessageActions;
  /** The message, approval or question a notification pointed at: it is drawn with a ring. */
  target?: string | null | undefined;
  /** The face beside a sent message (not in TurnPanel Personal). Null when there is none to show. */
  sender?(by: ActorRef | undefined): { id?: string; name: string; image?: string | null } | null;
  /** Opens the harness's sign-in, offered beside a turn that failed because the person isn't signed in. */
  signIn?: (() => void) | undefined;
  recoverSandbox?: (() => Promise<void>) | undefined;
  /** Where another job of this space opens: a tool row that ran the harness's own sub-agent links to its job. */
  jobHref?: ((jobId: string) => string) | undefined;
  /**
   * The person's "Show edits and writes expanded" preference (Settings > Chat): edits and writes start open, and
   * stay in view on their own lines when the run folds once its turn has ended.
   */
  expandEdits?: boolean | undefined;
  /**
   * What the job waits for in the background now that its turn is over (jobs.md section 3, "Waiting in the
   * background"): the chat says so in the heartbeat's place and keeps the last run open, as while it works.
   */
  background?: BackgroundWaitContext | undefined;
}

export interface BackgroundWaitContext {
  items: readonly BackgroundItem[];
  open?: ((item: BackgroundItem) => void) | undefined;
  onStop?: ((item: BackgroundItem) => Promise<void>) | undefined;
}

/** The link to another job of the space (a sub-agent's, a helper's), where the transcript can link to jobs. */
function jobLink(jobId: string, ctx: TranscriptContext): { href: string; open: () => void } | undefined {
  if (!ctx.jobHref) return undefined;
  const href = ctx.jobHref(jobId);
  return {
    href,
    open: () => (ctx.host.navigate ? ctx.host.navigate(href) : window.location.assign(href)),
  };
}

/** The link from a call that ran one of the harness's own sub-agents to that sub-agent's job. */
function childLink(call: ToolCall, ctx: TranscriptContext): { href: string; open: () => void } | undefined {
  return call.childJobId ? jobLink(call.childJobId, ctx) : undefined;
}

function ModelRecovery({ ctx, message }: { ctx: TranscriptContext; message: string }) {
  const href = ctx.modelSettings ?? "/settings/models?tab=providers";
  return (
    <>
      {providerFailureMessage(message)}{" "}
      {ctx.modelSettings === null ? (
        "Ask an administrator for help with provider settings."
      ) : (
        <a
          className="link"
          href={href}
          onClick={(event) => {
            if (
              !ctx.host.navigate ||
              event.button !== 0 ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            ctx.host.navigate(href);
          }}
        >
          Check models
        </a>
      )}
    </>
  );
}

function SignInAction({ ctx, code }: { ctx: TranscriptContext; code: string | undefined }) {
  if (code !== "auth_required" || !ctx.signIn) return null;
  return (
    <span className="mt-2 block">
      <Button size="sm" variant="tonal" onClick={ctx.signIn}>
        Sign in to {ctx.harnessLabel}
      </Button>
    </span>
  );
}

// Before the sandbox error had a code, these exact messages were recorded in the transcript.
const LEGACY_CODEX_SANDBOX_ERROR =
  "Codex's sandbox can't run in this space, because its user namespaces are blocked";

function SandboxRecovery({ recover }: { recover: () => Promise<void> }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <div className="mt-2 space-y-2">
      <p>{ALWAYS_ALLOW_WARNING} The space will be the only sandbox. Your message runs again in this mode.</p>
      <Button
        size="sm"
        variant="tonal"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setError(undefined);
          try {
            await recover();
          } catch (err) {
            setError(err instanceof Error ? err.message : "Couldn't change the permission mode.");
          } finally {
            setPending(false);
          }
        }}
      >
        {pending ? "Retrying…" : "Retry with Always allow"}
      </Button>
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

/** The person's bubble: refractive sky-indigo wash, 18/18/6/18 corners, right-aligned, 75% wide (90% on phones). */
const BUBBLE =
  "max-w-[75%] break-words rounded-[18px_18px_6px_18px] border border-[color-mix(in_oklab,var(--color-sky)_22%,var(--color-line))] bg-[linear-gradient(135deg,color-mix(in_oklab,var(--color-sky)_13%,var(--color-sheet)),color-mix(in_oklab,var(--color-indigo)_8%,var(--color-sheet)))] px-4 py-3 text-ink [overflow-wrap:anywhere] max-sm:max-w-[90%]";

/**
 * A message on its way: the person's bubble, faded, with what it is waiting for under it. The transcript draws the
 * real one when it arrives.
 */
export function PendingMessage({ text, waitingFor }: { text: string; waitingFor: string }) {
  return (
    <div role="status" className="fade-in flex min-w-0 flex-col items-end gap-1.5">
      <div className={`${BUBBLE} whitespace-pre-wrap text-body opacity-60`}>{text}</div>
      <span className="flex items-center gap-1.5 pr-1 text-micro text-ink-muted">
        <ClockIcon aria-hidden="true" className="size-3.5 shrink-0" />
        {waitingFor}
      </span>
    </div>
  );
}

function Timestamp({ value, className = "" }: { value: string | undefined; className?: string }) {
  const label = formatMessageTimestamp(value);
  if (!label || !value) return null;
  return (
    <time
      dateTime={value}
      title={formatDateTime(value)}
      className={`select-none font-mono text-micro leading-none tabular-nums text-ink-subtle ${className}`}
    >
      {label}
    </time>
  );
}

function SenderFace({ ctx, by }: { ctx: TranscriptContext; by: ActorRef | undefined }) {
  const who = ctx.sender?.(by);
  if (!who) return null;
  const name = who.name || "A teammate";
  return (
    <span
      title={name}
      role="img"
      aria-label={name}
      data-sender-face=""
      className="inline-flex shrink-0 self-end"
    >
      <PersonAvatar name={name} id={who.id} image={who.image ?? null} size="sm" className="!size-6" />
    </span>
  );
}

// ---------- the person's messages ----------

type UserItem = Extract<Item, { type: "user" }>;

/** A user turn with its actions beside it and an in-place editor, as v1 had. Editing continues from here. */
function UserMessage({
  item,
  ctx,
  following,
}: {
  item: UserItem;
  ctx: TranscriptContext;
  /** How many messages come after this one in the conversation (what an edit or delete would remove). */
  following: number;
}) {
  const a = ctx.actions;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.text);
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Error | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const reason = a.busyReason;
  const canSubmit = Boolean(draft.trim() || item.attachments.length > 0);

  useEffect(() => {
    if (!editing) return;
    const el = editor.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  const cancel = () => {
    setDraft(item.text);
    setConfirming(false);
    setFailure(null);
    setEditing(false);
  };
  const submit = async () => {
    if (!canSubmit || pending) return;
    if (following > 0 && !confirming) {
      setConfirming(true);
      return;
    }
    setPending(true);
    setFailure(null);
    try {
      await a.edit(item.messageId, { text: draft, attachments: item.attachments });
      setEditing(false);
      setConfirming(false);
    } catch (e) {
      setFailure(e instanceof Error ? e : new Error("The edit didn't go through."));
    } finally {
      setPending(false);
    }
  };

  return (
    // On a phone the actions are one row under the bubble; wider, a row beside it that shows on hover.
    <div className="group flex min-w-0 flex-col items-end gap-1 sm:flex-row sm:items-end sm:justify-end sm:gap-2">
      <div className={`flex flex-row max-sm:order-last sm:self-center ${editing ? "hidden" : REVEAL}`}>
        <CopyButton text={item.text} label="Copy message" />
        {a.canAct ? (
          a.rewindBlocked ? (
            <HistoryButton label="Edit and fork are unavailable" reason={a.rewindBlocked}>
              <ArrowUturnLeftIcon aria-hidden="true" className="size-4" />
            </HistoryButton>
          ) : (
            <>
              <HistoryButton
                label="Edit message and run again"
                reason={reason}
                onClick={() => {
                  setDraft(item.text);
                  setEditing(true);
                }}
              >
                <PencilSquareIcon aria-hidden="true" className="size-4" />
              </HistoryButton>
              <HistoryButton
                label="Fork a new job through this message"
                reason={reason}
                onClick={() => void a.fork(item.messageId).catch(() => {})}
              >
                <ShareIcon aria-hidden="true" className="size-4" />
              </HistoryButton>
              <HistoryButton label="Delete this message" reason={reason} onClick={() => setDeleting(true)}>
                <TrashIcon aria-hidden="true" className="size-4" />
              </HistoryButton>
            </>
          )
        ) : null}
      </div>
      <div
        className={`flex min-w-0 items-end justify-end gap-2 ${editing ? "w-full" : "max-w-[75%] max-sm:max-w-[90%]"}`}
      >
        <div className={`${BUBBLE} !max-w-full ${editing ? "w-full min-w-0" : ""}`}>
          {item.attachments.length > 0 ? (
            <div className={item.text || editing ? "mb-2" : ""}>
              <SentAttachments spaceId={a.spaceId} attachments={item.attachments} />
            </div>
          ) : null}
          {editing ? (
            <div>
              <textarea
                ref={editor}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    if (confirming) setConfirming(false);
                    else cancel();
                  } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void submit();
                  }
                }}
                aria-label="Edit message"
                rows={Math.max(3, Math.min(10, draft.split("\n").length))}
                className="block w-full min-w-0 resize-y rounded-sm bg-sheet px-3 py-2 text-body leading-relaxed text-ink outline-none transition-shadow duration-200 focus:shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-splash)_28%,transparent)]"
              />
              {confirming ? (
                <div
                  role="alertdialog"
                  aria-label="Run this edit from here?"
                  className="mt-2 flex min-h-9 items-center gap-1 rounded-sm bg-sheet px-1"
                >
                  <span className="min-w-0 flex-1 truncate text-micro text-ink">
                    {following === 1 ? "Remove the next message?" : `Remove the next ${following} messages?`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={pending}
                    className="h-7 shrink-0 rounded-sm px-3 text-micro font-medium text-ink-muted hover:bg-wash hover:text-ink disabled:opacity-40"
                  >
                    Keep
                  </button>
                  <button
                    type="button"
                    onClick={() => void submit()}
                    disabled={pending}
                    className="inline-flex h-7 shrink-0 items-center rounded-sm bg-error px-3 text-micro font-semibold text-primary-content hover:opacity-90 disabled:opacity-40"
                  >
                    Remove
                  </button>
                </div>
              ) : (
                <div className="mt-2 flex min-h-9 items-center justify-end gap-1">
                  <span className="mr-auto min-w-0 truncate font-mono text-micro text-ink-subtle">
                    {following > 0
                      ? `runs again from here, removes ${following} ${following === 1 ? "message" : "messages"} after`
                      : "runs again from here"}
                  </span>
                  <button
                    type="button"
                    onClick={cancel}
                    disabled={pending}
                    className="h-7 shrink-0 rounded-sm px-3 text-micro font-medium text-ink-muted hover:bg-wash hover:text-ink disabled:opacity-40"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => void submit()}
                    disabled={!canSubmit || pending}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-sm bg-primary px-3 text-micro font-semibold text-primary-content hover:opacity-90 disabled:opacity-40"
                  >
                    <PaperAirplaneIcon aria-hidden="true" className="size-3" />
                    Submit
                  </button>
                </div>
              )}
              {failure ? (
                <p role="alert" className="mt-1 text-micro text-error-ink">
                  {failure.message}
                </p>
              ) : null}
            </div>
          ) : (
            <>
              {item.text ? (
                <div className="whitespace-pre-wrap break-words text-body [overflow-wrap:anywhere]">
                  {item.text}
                </div>
              ) : null}
              <Timestamp value={item.at} className="mt-1.5 block text-right" />
            </>
          )}
        </div>
        <SenderFace ctx={ctx} by={item.by} />
      </div>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title="Delete this message?"
        confirmLabel="Delete"
        danger
        pending={pending}
        error={failure}
        onConfirm={() => {
          setPending(true);
          setFailure(null);
          a.remove(item.messageId).then(
            () => {
              setPending(false);
              setDeleting(false);
            },
            (e: unknown) => {
              setPending(false);
              setFailure(e instanceof Error ? e : new Error("The message couldn't be deleted."));
            },
          );
        }}
      >
        <p>
          {following > 0
            ? `It and the ${following} ${following === 1 ? "message" : "messages"} after it come out of the conversation, and the agent carries on from before it.`
            : "It comes out of the conversation, and the agent carries on from before it."}
        </p>
        <p>The events stay in storage, but they are no longer part of the transcript.</p>
      </ConfirmDialog>
    </div>
  );
}

function SteerMessage({ item, spaceId }: { item: Extract<Item, { type: "steer" }>; spaceId: string }) {
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <div className={`${BUBBLE} whitespace-pre-wrap text-body`}>
        {item.attachments.length > 0 ? (
          <div className={item.text ? "mb-2" : ""}>
            <SentAttachments spaceId={spaceId} attachments={item.attachments} />
          </div>
        ) : null}
        {item.text}
        <Timestamp value={item.at} className="mt-1.5 block text-right" />
      </div>
      <p className="text-micro text-ink-subtle">Sent while it was working</p>
    </div>
  );
}

// ---------- the agent's run ----------

const dedent = (text: string): string => {
  const lines = text.replace(/^\n+/, "").replace(/\s+$/, "").split("\n");
  let min = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (!line.trim()) continue;
    min = Math.min(min, line.match(/^[ \t]*/)?.[0].length ?? 0);
  }
  return Number.isFinite(min) && min > 0 ? lines.map((l) => l.slice(min)).join("\n") : lines.join("\n");
};

/** Ticks locally while reasoning is live so the timer doesn't re-render the whole Thinking block or its markdown. */
function LiveThinkingDuration({ startedAt }: { startedAt: string }) {
  const now = useVisibleNow(true, isLowSpecDevice() ? 250 : 100);
  const start = useMemo(() => Date.parse(startedAt), [startedAt]);
  const took = Math.max(0, now - start);
  return <span className="font-normal tabular-nums text-ink-subtle">- {formatDuration(took, true)}</span>;
}

/** Reasoning as a quiet timeline line: an indigo glyph, the label, a muted duration, a caret; opens to the text. */
const Thinking = memo(function Thinking({
  item,
  store,
}: {
  item: Extract<Item, { type: "thinking" }>;
  store: TranscriptStore;
}) {
  const [show, setShow] = useState(false);
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const text = useStreamedText(store, `t:${item.messageId}`);
  const live = !item.complete;

  useEffect(() => {
    if (live && show && follow.current && panel.current) panel.current.scrollTop = panel.current.scrollHeight;
  }, [live, show, text]);

  const took = item.complete ? between(item.startedAt, item.endedAt) : null;
  const label = item.hidden
    ? "Thought it through, not shown by the harness"
    : live
      ? "Thinking..."
      : "Reasoning";
  return (
    <div className="flex flex-col items-stretch text-ui">
      <button
        type="button"
        aria-expanded={show}
        aria-controls={id}
        disabled={item.hidden}
        onClick={() => {
          follow.current = true;
          setShow((v) => !v);
        }}
        className={`group/reasoning -mx-2 flex min-h-6 w-[calc(100%+1rem)] items-center gap-2 whitespace-nowrap rounded-sm px-2 transition-colors duration-100 hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary disabled:hover:bg-transparent coarse:min-h-8 ${
          live || show ? "text-ink" : "text-ink-muted hover:text-ink"
        }`}
      >
        <span aria-hidden="true" className={`${STEP_GLYPH} ${STEP_TONE.reasoning}`}>
          <LightBulbIcon className={`size-3.5 ${live ? "thinking-dot" : ""}`} />
        </span>
        <span className="font-medium">{label}</span>
        {!item.hidden ? (
          live ? (
            <LiveThinkingDuration startedAt={item.startedAt} />
          ) : took !== null && took > 0 ? (
            <span className="font-normal tabular-nums text-ink-subtle">- {formatDuration(took, true)}</span>
          ) : null
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-2 text-ink-subtle">
          {live && !item.hidden ? (
            <span className="text-micro font-normal">{show ? "Hide" : "Show"}</span>
          ) : null}
          {item.hidden ? null : (
            <Caret
              open={show}
              group="group-hover/reasoning:opacity-100 group-focus-visible/reasoning:opacity-100"
            />
          )}
        </span>
      </button>
      {show && !item.hidden ? (
        <section
          id={id}
          ref={panel}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region has to take focus to scroll by keyboard
          tabIndex={0}
          aria-label="Reasoning details"
          // Reasoning is internal: find in the transcript and the response copy leave it out.
          data-find-skip
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
          className="mt-1 mb-2 h-48 min-w-0 overflow-y-auto overscroll-contain break-words border-l-2 border-indigo/25 pl-4 text-ui text-ink-muted [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-primary sm:ml-7"
        >
          {text.trim() ? <MessageMarkdown streaming={live}>{dedent(text)}</MessageMarkdown> : "..."}
        </section>
      ) : null}
    </div>
  );
});

const AssistantText = memo(function AssistantText({
  item,
  ctx,
}: {
  item: Extract<Item, { type: "assistant" }>;
  ctx: TranscriptContext;
}) {
  const text = useStreamedText(ctx.store, `a:${item.messageId}`);
  // A message that so far is only reasoning has nothing to read yet; its reasoning rows stand above it.
  if (!text.trim()) return null;
  if (item.interim) {
    // An update that is only line breaks (models sometimes write a bare `<br>` between tool calls) says nothing.
    if (text.split(/<br\s*\/?>/i).every((part) => !part.trim())) return null;
    if (ctx.mergeRuns)
      return (
        <div className="min-w-0 text-ui text-ink-muted" data-message-id={item.messageId}>
          <Prose text={text} host={ctx.host} streaming={!item.complete} />
        </div>
      );
    // v1's interim text: an update between tool calls sits in the quiet activity timeline with the calls, marked
    // with a brain in the same small square as their icons, so it reads as the agent thinking aloud, not the reply.
    return (
      <div
        className="flex min-w-0 items-start gap-2 py-1 text-ui text-ink-muted"
        data-message-id={item.messageId}
      >
        <span aria-hidden="true" className={`${STEP_GLYPH} ${STEP_TONE.neutral} text-micro leading-none`}>
          🧠
        </span>
        <div
          className={`min-w-0 ${ctx.wide ? "max-w-full flex-1" : "max-w-[72ch]"} break-words [overflow-wrap:anywhere] [&_h3]:mt-2 [&_h3]:text-micro [&_h4]:mt-2 [&_h4]:text-micro`}
        >
          <Prose text={text} host={ctx.host} streaming={!item.complete} />
        </div>
      </div>
    );
  }
  return (
    <div
      className={`${ctx.wide ? "max-w-full" : "max-w-[72ch]"} text-body text-ink`}
      data-message-id={item.messageId}
    >
      <Prose text={text} host={ctx.host} streaming={!item.complete} />
    </div>
  );
});

function PlanList({ plan }: { plan: readonly PlanEntry[] }) {
  const done = plan.filter((p) => p.status === "done").length;
  return (
    <section aria-label="Plan" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
      <h3 className="text-micro font-semibold text-ink-subtle">
        Plan, {done} of {plan.length} done
      </h3>
      <ul className="flex flex-col gap-1.5">
        {plan.map((p, i) => (
          <li key={`${i}-${p.text}`} className="flex items-start gap-2 text-ui">
            <span
              aria-hidden="true"
              className={`mt-[3px] flex size-4 shrink-0 items-center justify-center rounded-full ${
                p.status === "done"
                  ? "bg-accent text-primary-content"
                  : p.status === "in_progress"
                    ? "working-ring border-2 border-accent"
                    : "border-2 border-line"
              }`}
            >
              {p.status === "done" ? <CheckIcon className="size-3" /> : null}
            </span>
            <span className={p.status === "done" ? "text-ink-muted line-through" : "text-ink"}>{p.text}</span>
            <span className="sr-only">
              {p.status === "done" ? "Done" : p.status === "in_progress" ? "In progress" : "To do"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The quiet generation readout under a reply: how long, how many tokens, how fast, what it cost. */
function Stats({ stats }: { stats: TurnStats | undefined }) {
  if (!stats?.endedAt) return null;
  const ms = between(stats.startedAt, stats.endedAt);
  if (ms === null || ms < 0) return null;
  const parts = [formatDuration(ms, true)];
  if (stats.outputTokens > 0) {
    parts.push(`${stats.outputTokens} tok`);
    const perSec = stats.outputTokens / Math.max(ms / 1000, 0.001);
    if (perSec > 0 && ms > 1000) parts.push(`${perSec >= 10 ? perSec.toFixed(0) : perSec.toFixed(1)} tok/s`);
  }
  if (stats.costUsd !== null) {
    parts.push(
      stats.costUsd <= 0
        ? "free"
        : stats.costUsd < 0.01
          ? `$${stats.costUsd.toFixed(4)}`
          : `$${stats.costUsd.toFixed(2)}`,
    );
  }
  return (
    <div className="min-w-0 select-none font-mono text-micro tabular-nums text-ink-subtle">
      <span className="leading-none">{parts.join(" · ")}</span>
    </div>
  );
}

interface Run {
  key: string;
  parts: RunPart[];
  turnId?: string | undefined;
  /**
   * A finished turn a note woke that ended with nothing to read (Director's quiet turns, director.md section 6): it
   * shows as a line for its notes and what it did, without the agent's header and footer.
   */
  quiet?: boolean;
  /** Merged into the reply before it (`mergeRuns`): no header of its own, the time it began instead. */
  continued?: boolean;
  /** Another run merges after it: its footer waits for the last one. */
  followed?: boolean;
}

type Row =
  | { kind: "user"; block: UserItem; following: number }
  | { kind: "steer"; block: Extract<Item, { type: "steer" }> }
  | { kind: "run"; run: Run }
  | { kind: "compaction"; block: Extract<Item, { type: "notice" }> }
  | { kind: "jobEvent"; block: Extract<Item, { type: "notice" }> };

/** Notices about the job rather than the turn (a harness switch, a takeover): a centered line between turns. */
const JOB_EVENTS: ReadonlySet<string> = new Set(["harness_switched", "taken_over"]);

/** Splits the transcript into the person's messages and the agent's runs between them. */
function toRows(blocks: Block[]): Row[] {
  const rows: Row[] = [];
  let run: Run | null = null;
  const close = () => {
    run = null;
  };
  // How many messages follow each block, counted once from the end.
  const after: number[] = new Array(blocks.length);
  for (let i = blocks.length - 1, n = 0; i >= 0; i--) {
    after[i] = n;
    const b = blocks[i];
    if (b?.type === "user" || b?.type === "assistant") n++;
  }
  blocks.forEach((block, index) => {
    if (block.type === "user") {
      close();
      rows.push({ kind: "user", block, following: after[index] ?? 0 });
      return;
    }
    if (block.type === "steer") {
      close();
      rows.push({ kind: "steer", block });
      return;
    }
    if (block.type === "notice" && block.code === "compaction") {
      close();
      rows.push({ kind: "compaction", block });
      return;
    }
    if (block.type === "notice" && JOB_EVENTS.has(block.code)) {
      close();
      rows.push({ kind: "jobEvent", block });
      return;
    }
    // A reply, or a note that started a turn, begins a new run when its turn isn't the run's.
    const turn = block.type === "assistant" || block.type === "systemNote" ? block.turnId : undefined;
    if (turn && run?.turnId && run.turnId !== turn) close();
    if (!run) {
      run = { key: block.key, parts: [], turnId: turn };
      rows.push({ kind: "run", run });
    }
    run.turnId ??= turn;
    run.parts.push(block);
  });
  return rows;
}

type DirectorNote = Extract<RunPart, { type: "systemNote" }>;
function directorNote(part: RunPart | Step | undefined): part is DirectorNote {
  return (
    part?.type === "systemNote" &&
    (part.note.kind === "director.events" ||
      part.note.kind === "director.heartbeat" ||
      part.note.kind === "director.outcome_check" ||
      part.note.kind === "director.self_wake" ||
      part.note.kind === "director.canvas_action")
  );
}

function activityPart(part: RunPart | Step, expandEdits: boolean) {
  if (directorNote(part) || part.type === "step" || part.type === "thinking") return true;
  if (part.type !== "tool" && part.type !== "toolGroup") return false;
  return callsOf(part).every(
    (c) =>
      !c.childJobId &&
      !opensByDefault(c.category, expandEdits) &&
      c.status !== "running" &&
      (!c.approval || c.approval.resolved),
  );
}

/** Consecutive background turns can share a disclosure. Keep the reply's own turn for stats and actions. */
function mergeRuns(rows: Row[], expandEdits: boolean): Row[] {
  const joined: Row[] = [];
  let pending: Run | undefined;
  for (const row of rows) {
    if (pending && (row.kind !== "run" || !directorNote(row.run.parts[0]))) {
      joined.push({ kind: "run", run: pending });
      pending = undefined;
    }
    if (row.kind !== "run") {
      joined.push(row);
      continue;
    }
    const run = row.run;
    if (run.quiet && directorNote(run.parts[0]) && run.parts.every((p) => activityPart(p, expandEdits))) {
      pending ??= { ...run, parts: [] };
      pending.parts.push(...run.parts);
      continue;
    }
    joined.push(pending ? { kind: "run", run: { ...run, parts: [...pending.parts, ...run.parts] } } : row);
    pending = undefined;
  }
  if (pending) joined.push({ kind: "run", run: pending });
  return joined;
}

/** Parts a quiet run leaves out: its empty replies and events the harness sent that TurnPanel doesn't show. */
const quietDrops = (p: RunPart) =>
  p.type === "assistant" || (p.type === "notice" && p.code === "unmapped_event");

/**
 * Marks the quiet runs (director.md section 6): finished, started by a note, nothing to read in any reply, nothing
 * waiting on a person and no failure. Quiet runs that only hold notes, one after another, become one line.
 */
function quietRuns(
  rows: Row[],
  textOf: (messageId: string) => string,
  active: boolean,
  director: boolean,
): Row[] {
  const lastRun = rows.reduce((at, r, i) => (r.kind === "run" ? i : at), -1);
  const out: Row[] = [];
  const notesOnly = (parts: readonly RunPart[]) => parts.every((p) => p.type === "systemNote");
  rows.forEach((row, i) => {
    if (row.kind !== "run" || (active && i === lastRun)) {
      out.push(row);
      return;
    }
    const parts = row.run.parts;
    // Started by its note: the note opens the run and carries the run's turn.
    const opener = parts[0];
    const quiet =
      opener?.type === "systemNote" &&
      opener.turnId !== undefined &&
      opener.turnId === row.run.turnId &&
      parts.every(
        (p) =>
          p.type !== "assistant" || (director && p.phase === "commentary") || !textOf(p.messageId).trim(),
      ) &&
      !parts.some(
        (p) =>
          p.type === "approval" ||
          p.type === "question" ||
          p.type === "elicitation" ||
          p.type === "request" ||
          (p.type === "turnEnd" && p.error !== undefined),
      );
    if (!quiet) {
      out.push(row);
      return;
    }
    const kept = parts.filter((p) => !quietDrops(p));
    const prev = out.at(-1);
    if (
      prev?.kind === "run" &&
      prev.run.quiet &&
      (!director || (!directorNote(opener) && !directorNote(prev.run.parts[0]))) &&
      notesOnly(prev.run.parts) &&
      notesOnly(kept)
    ) {
      out[out.length - 1] = { kind: "run", run: { ...prev.run, parts: [...prev.run.parts, ...kept] } };
      return;
    }
    out.push({ kind: "run", run: { ...row.run, parts: kept, quiet: true } });
  });
  return out;
}

/**
 * A finished stretch of work as one line, as v1 drew it: an emoji, a sentence of what it did, its step count and
 * time. It opens to the calls, reasoning and updates inside, in order. Folding happens when the step finishes, so
 * a step folds on its own as the turn moves on; it opens only when asked.
 */
function StepRow({ step, ctx }: { step: Step; ctx: TranscriptContext }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const failed = step.calls.filter((c) => c.status === "error").length;
  const total = step.calls.reduce((sum, c) => sum + (between(c.startedAt, c.endedAt) ?? 0), 0);
  const steps = step.parts.reduce(
    (n, p) =>
      n +
      (p.type === "tool"
        ? 1
        : p.type === "toolGroup"
          ? p.calls.length
          : p.type === "thinking" || (p.type === "assistant" && ctx.store.getText(`a:${p.messageId}`).trim())
            ? 1
            : 0),
    0,
  );
  const title = stepTitle(step.calls, ctx.mergeRuns);
  return (
    <div className="text-ui">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
        className="group/trace-group -mx-2 flex min-h-6 w-[calc(100%+1rem)] items-center gap-2 rounded-sm px-2 text-left transition-colors duration-100 hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-8"
      >
        <CategoryGlyph category={stepCategory(step.calls)} tone="done" />
        <span
          title={title}
          className={`line-clamp-2 min-w-0 break-words transition-colors duration-100 [overflow-wrap:anywhere] ${
            open ? "font-medium text-ink" : "text-ink-muted group-hover/trace-group:text-ink"
          }`}
        >
          {title}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-micro text-ink-subtle tabular-nums">
          {failed ? <span className="text-error-ink">{failed} failed</span> : null}
          {ctx.mergeRuns ? null : <span>{steps} steps</span>}
          {total > 0 ? <span>{formatDuration(total)}</span> : null}
          <Caret
            open={open}
            group="group-hover/trace-group:opacity-100 group-focus-visible/trace-group:opacity-100"
          />
        </span>
      </button>
      {open ? (
        <div id={id} className={`mt-1 mb-1 ml-2 border-l-2 border-line pl-4 ${RUN_COLUMN}`}>
          {step.parts.map((p) => renderPart(p, ctx))}
        </div>
      ) : null}
    </div>
  );
}

/** Whether this one is answered in the prompt pinned above the composer, so the chat only notes it. */
function pinnedHere(
  part: Extract<Item, { type: "approval" | "question" | "elicitation" | "request" }>,
  ctx: TranscriptContext,
): boolean {
  return ctx.answersPinned === true && isPendingForYou(part, ctx.responder, ctx.requestHost);
}

/** `live`: the run is still working, so its groups stay open. */
function renderPart(part: RunPart | Step, ctx: TranscriptContext, live = false): React.ReactNode {
  switch (part.type) {
    case "step":
      return <StepRow key={part.key} step={part} ctx={ctx} />;
    case "assistant":
      return <AssistantText key={part.key} item={part} ctx={ctx} />;
    case "thinking":
      return <Thinking key={part.key} item={part} store={ctx.store} />;
    case "tool":
      return (
        <ToolRow
          key={part.key}
          call={part}
          director={ctx.mergeRuns}
          child={childLink(part, ctx)}
          expandEdits={ctx.expandEdits ?? false}
          viewer={ctx.responder.personId}
          pathHost={ctx.host}
        />
      );
    case "toolGroup":
      return (
        <ToolGroupRow
          key={part.key}
          group={part}
          director={ctx.mergeRuns}
          live={live}
          expandEdits={ctx.expandEdits ?? false}
          viewer={ctx.responder.personId}
          pathHost={ctx.host}
        />
      );
    case "approval":
      return (
        <div key={part.key} className="my-1" data-target={part.approvalId}>
          {pinnedHere(part, ctx) ? (
            <PendingLine item={part} />
          ) : (
            <ApprovalCard item={part} responder={ctx.responder} />
          )}
        </div>
      );
    case "request":
      return (
        <div key={part.key} className="my-1" data-target={part.requestId}>
          {pinnedHere(part, ctx) ? (
            <PendingLine item={part} />
          ) : (
            <RequestCard item={part} host={ctx.requestHost} />
          )}
        </div>
      );
    case "elicitation":
      return (
        <div key={part.key} className="my-1" data-target={part.elicitationId}>
          {pinnedHere(part, ctx) ? (
            <PendingLine item={part} />
          ) : (
            <ElicitationCard item={part} responder={ctx.responder} />
          )}
        </div>
      );
    case "question":
      return (
        <div key={part.key} className="my-1" data-target={part.questionId}>
          {pinnedHere(part, ctx) ? (
            <PendingLine item={part} />
          ) : (
            <QuestionCard item={part} responder={ctx.responder} />
          )}
        </div>
      );
    case "surface":
      return (
        <div key={part.key} className="my-2 w-full min-w-0">
          <Surface
            framed
            title={part.title}
            surfaceId={part.surfaceId}
            surface={part.surface}
            host={ctx.surfaceHost(part.surfaceId)}
            archived={ctx.archived}
            answeredBy={part.result ? part.result.by.id : null}
          />
        </div>
      );
    case "systemNote":
      return (
        <SystemNoteRow
          key={part.key}
          part={part}
          helperLink={part.note.helper ? jobLink(part.note.helper.jobId, ctx) : undefined}
        />
      );
    case "notice":
      if (part.code === "unmapped_event")
        return (
          <details key={part.key} className="py-1 text-ui text-ink-muted">
            <summary className="cursor-pointer">
              {part.text}
              {(part.count ?? 1) > 1 ? ` (${part.count})` : ""}
            </summary>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-micro">
              {part.raw ?? part.text}
            </pre>
          </details>
        );
      return (
        <QuietLine
          key={part.key}
          icon={
            part.code === "permission_mode_changed"
              ? AdjustmentsHorizontalIcon
              : part.code === "taken_over"
                ? ArrowsRightLeftIcon
                : part.level === "warning"
                  ? ExclamationTriangleIcon
                  : InformationCircleIcon
          }
          tone={part.level === "warning" ? "warning" : "neutral"}
        >
          {part.code === "usage_paused" ? localUsageNotice(part.text) : part.text}
          {part.at ? (
            <>
              {" "}
              <Time iso={part.at} />
            </>
          ) : null}
        </QuietLine>
      );
    case "helper":
      if (part.reports && part.reports.length > 1)
        return (
          <div key={part.key} role="status" aria-live="polite">
            <details className="py-1 text-ui text-ink-muted">
              <summary className="cursor-pointer">
                {new Set(part.reports.map((report) => report.jobId)).size}{" "}
                {new Set(part.reports.map((report) => report.jobId)).size === 1 ? "helper" : "helpers"}{" "}
                {part.report.event === "completed" ? "finished" : "reported back"}{" "}
                {part.at ? <Time iso={part.at} /> : null}
              </summary>
              {part.reports.map((report, index) => (
                <HelperReportCard
                  key={`${report.jobId}:${index}`}
                  report={report}
                  link={jobLink(report.jobId, ctx)}
                  harnessLabel={ctx.labelOf?.(report.harness) ?? report.harness}
                  at={part.at}
                />
              ))}
            </details>
          </div>
        );
      return (
        <HelperReportCard
          key={part.key}
          report={part.report}
          at={part.at}
          link={jobLink(part.report.jobId, ctx)}
          harnessLabel={ctx.labelOf?.(part.report.harness) ?? part.report.harness}
        />
      );
    case "error":
      if (part.error.code === "provider_error")
        return (
          <Callout key={part.key} tone="danger" role="alert" title="Model unavailable">
            <ModelRecovery ctx={ctx} message={part.error.message} />
          </Callout>
        );
      if (part.error.code === "harness_failed" && part.error.message.includes(LEGACY_CODEX_SANDBOX_ERROR))
        return null;
      return (
        <Callout key={part.key} tone="danger" role="alert" title="Something went wrong">
          {part.error.message}
          {part.error.retryable && !part.error.message.endsWith("Send a message to try again.")
            ? " You can send a message to try again."
            : ""}
          <SignInAction ctx={ctx} code={part.error.code} />
        </Callout>
      );
    case "turnEnd": {
      if (part.outcome === "failed" && part.error?.code === "provider_error")
        return (
          <Callout key={part.key} tone="danger" role="alert" title="Job failed">
            <ModelRecovery ctx={ctx} message={part.error.message} />
          </Callout>
        );
      // Older turns recorded this exact startup failure before it had a specific code.
      const legacySandboxFailure =
        part.error?.code === "unavailable" && part.error.message.startsWith(LEGACY_CODEX_SANDBOX_ERROR);
      const spaceSandboxFailure = legacySandboxFailure || part.error?.code === "space_sandbox_unavailable";
      if (spaceSandboxFailure || part.error?.code === "host_sandbox_unavailable")
        return (
          <Callout key={part.key} tone="danger" role="alert" title="Codex sandbox unavailable">
            {legacySandboxFailure
              ? "Codex could not create the user namespace its sandbox needs in this space."
              : part.error?.message}
            {spaceSandboxFailure && ctx.recoverSandbox ? (
              <SandboxRecovery recover={ctx.recoverSandbox} />
            ) : null}
          </Callout>
        );
      return (
        <QuietLine
          key={part.key}
          icon={
            part.outcome === "stopped"
              ? StopCircleIcon
              : part.outcome === "interrupted"
                ? ExclamationTriangleIcon
                : XCircleIcon
          }
          tone={part.outcome === "failed" ? "warning" : "neutral"}
        >
          {part.outcome === "stopped"
            ? "Stopped. Send a message to continue."
            : part.outcome === "interrupted"
              ? "This turn was cut off. Send a message to continue."
              : ["rate_limited", "billing_error", "usage_limit"].includes(part.error?.code ?? "")
                ? statusLook({ status: "paused_usage_limit", resumesAt: part.error?.resetsAt }).word
                : `This turn failed${part.error ? `: ${part.error.message}` : "."}`}
          {part.outcome === "failed" ? <SignInAction ctx={ctx} code={part.error?.code} /> : null}
        </QuietLine>
      );
    }
  }
}

/** The agent's tile, name and time above its work; the body hangs under the name on anything wider than a phone. */
function AgentRun({
  run,
  ctx,
  turnActive,
  last,
  latestAssistantId,
  userBefore,
  ratings,
  turn,
}: {
  run: Run;
  ctx: TranscriptContext;
  turnActive: boolean;
  last: boolean;
  /** The last assistant message of the whole transcript: the one a retry runs again. */
  latestAssistantId: string | undefined;
  /** The person's message this run answers, the one a retry sends again. */
  userBefore: string | undefined;
  ratings: Readonly<Record<string, Rating>> | undefined;
  turn: TurnStats | undefined;
}) {
  const a = ctx.actions;
  const live = last && (ctx.turnActive ?? turnActive);
  // A run whose job waits in the background isn't finished: it stays open like a working one (ticket #12's fold).
  const open = live || (last && (ctx.background?.items.length ?? 0) > 0);
  const folded = useMemo(
    () =>
      foldSteps(run.parts, {
        ended: !open,
        director: ctx.mergeRuns,
        textOf: (messageId) => ctx.store.getText(`a:${messageId}`),
        standsAlone: ctx.expandEdits
          ? (part) => callsOf(part).some((c) => opensByDefault(c.category, true))
          : undefined,
      }),
    [run.parts, open, ctx.store, ctx.expandEdits, ctx.mergeRuns],
  );
  const sequence = ctx.mergeRuns ? folded.flatMap((p) => (p.type === "step" ? p.parts : [p])) : run.parts;
  const assistants = sequence.filter(
    (p): p is Extract<Item, { type: "assistant" }> =>
      p.type === "assistant" &&
      (!ctx.mergeRuns ||
        (!p.interim && (p.complete || !live) && !!ctx.store.getText(`a:${p.messageId}`).trim())),
  );
  const lastAssistant = assistants.at(-1);
  const startedAt = assistants[0]?.at;
  // Named for the harness that wrote it, which isn't the job's harness now if the job switched since.
  const writer = assistants[0]?.harness;
  const name = writer && ctx.labelOf ? ctx.labelOf(writer) : ctx.harnessLabel;
  const showFooter = assistants.length > 0 && !live && !run.followed;
  const copyText = () => assistants.map((p) => ctx.store.getText(`a:${p.messageId}`)).join("\n\n");
  const mine: Rating | undefined = ratings?.[a.personId];
  const reason = a.busyReason;
  const mayRetry = lastAssistant && lastAssistant.messageId === latestAssistantId && userBefore;
  const legacySandboxFailure = folded.some(
    (part) => part.type === "turnEnd" && part.error?.message.startsWith(LEGACY_CODEX_SANDBOX_ERROR),
  );
  const content = renderRunParts(
    legacySandboxFailure
      ? folded.filter((part) => part.type !== "notice" || part.code !== "harness_start_failed")
      : folded,
    ctx,
    live,
    turn,
  );
  if (!content.length) return null;
  return (
    <article aria-label={`${name} says`} className="group flex min-w-0 flex-col gap-2 break-words">
      {run.continued ? (
        <ContinuedAt
          at={startedAt ?? (run.parts.find((p) => "at" in p) as { at?: string } | undefined)?.at}
        />
      ) : (
        <div className="flex h-6 w-full min-w-0 items-center gap-2">
          <JobOrbit compact />
          <div className="shrink-0 font-display text-ui font-semibold text-ink">{name}</div>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Timestamp value={startedAt} />
            {lastAssistant && a.canAct ? (
              <span className={`flex ${REVEAL}`}>
                {a.rewindBlocked ? null : (
                  <HistoryButton
                    label="Fork a new job through this message"
                    reason={reason}
                    onClick={() => void a.fork(lastAssistant.messageId).catch(() => {})}
                  >
                    <ShareIcon aria-hidden="true" className="size-4" />
                  </HistoryButton>
                )}
              </span>
            ) : null}
          </div>
        </div>
      )}
      <div className="min-w-0 sm:pl-8">
        <div className={RUN_COLUMN}>{content}</div>
        {showFooter ? (
          <div className={`mt-3 flex items-center gap-x-2 ${ctx.mergeRuns ? "flex-wrap" : ""}`}>
            {ctx.mergeRuns ? null : <Stats stats={turn} />}
            <span className={`ml-auto flex items-center gap-0.5 ${ctx.mergeRuns ? "shrink-0" : ""}`}>
              {lastAssistant && a.canAct ? (
                <span className={`flex items-center ${REVEAL}`}>
                  <HistoryButton
                    label="Good response"
                    pressed={mine === "up"}
                    onClick={() =>
                      void a.rate(lastAssistant.messageId, mine === "up" ? "none" : "up").catch(() => {})
                    }
                  >
                    <HandThumbUpIcon aria-hidden="true" className="size-4" />
                  </HistoryButton>
                  <HistoryButton
                    label="Poor response"
                    pressed={mine === "down"}
                    onClick={() =>
                      void a.rate(lastAssistant.messageId, mine === "down" ? "none" : "down").catch(() => {})
                    }
                  >
                    <HandThumbDownIcon aria-hidden="true" className="size-4" />
                  </HistoryButton>
                  {mayRetry && !a.rewindBlocked ? (
                    <HistoryButton
                      label="Run this turn again"
                      reason={reason}
                      onClick={() => void a.retry(userBefore).catch(() => {})}
                    >
                      <ArrowPathIcon aria-hidden="true" className="size-4" />
                    </HistoryButton>
                  ) : null}
                </span>
              ) : null}
              <CopyResponse text={copyText} />
            </span>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/** Where a merged run began, between it and the reply before it: a short rule with the time. */
function ContinuedAt({ at }: { at: string | undefined }) {
  return (
    <div className="flex items-center gap-2 sm:pl-8" data-continued-at>
      <span aria-hidden="true" className="h-px w-4 bg-line" />
      {at ? <Timestamp value={at} /> : null}
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
    </div>
  );
}

function traceOnly(part: RunPart) {
  return (
    (part.type === "tool" || part.type === "toolGroup") &&
    !callsOf(part).some((c) => c.childJobId || (c.approval && !c.approval.resolved))
  );
}

function renderRunParts(parts: (RunPart | Step)[], ctx: TranscriptContext, live = false, turn?: TurnStats) {
  if (!ctx.mergeRuns) return parts.map((p) => renderPart(p, ctx, live));
  const sequence = parts.flatMap((p) => (p.type === "step" ? p.parts : [p]));
  const rows: React.ReactNode[] = [];
  const progress: RunPart[] = [];
  let reply = false;
  let failed = false;
  for (const part of sequence) {
    if (part.type === "thinking" || directorNote(part)) continue;
    if (traceOnly(part)) {
      if (callsOf(part).some((c) => c.status === "error")) failed = true;
      progress.push(part);
      continue;
    }
    if (part.type === "assistant") {
      if (live && !part.complete) continue;
      if (!ctx.store.getText(`a:${part.messageId}`).trim()) continue;
      if (part.interim) {
        progress.push(part);
        continue;
      }
      reply = true;
    }
    rows.push(renderPart(part, ctx, live));
  }
  if (!live && progress.length && (reply || failed || progress.some((p) => p.type === "assistant"))) {
    rows.push(
      <ProgressDetails key="progress" parts={progress} ctx={ctx} turn={turn} failed={failed && !reply} />,
    );
  }
  return rows;
}

function ProgressDetails({
  parts,
  ctx,
  turn,
  failed,
}: {
  parts: RunPart[];
  ctx: TranscriptContext;
  turn: TurnStats | undefined;
  failed: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ms = between(turn?.startedAt, turn?.endedAt);
  const label = failed
    ? "An action failed"
    : ms && ms > 0
      ? `Worked for ${formatDuration(ms)}`
      : "Work details";
  return (
    <div className="min-w-0 text-ui text-ink-muted">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={`flex w-fit items-center gap-1 py-1 hover:text-ink coarse:min-h-11 ${failed ? "text-warning-ink" : ""}`}
      >
        <ChevronDownIcon aria-hidden="true" className={`size-3.5 ${open ? "" : "-rotate-90"}`} />
        {label}
      </button>
      {open && (
        <div className={`mt-1 border-l border-line pl-3 ${RUN_COLUMN}`}>
          {parts.map((p) => renderPart(p, ctx))}
        </div>
      )}
    </div>
  );
}

type WorkUpdate = { key: string; parts: RunPart[]; notes: DirectorNote[] };
/** Partition before windowing so Work can show activity outside the visible chat viewport. */
function directorTimeline(rows: Row[], store: TranscriptContext["store"]) {
  const chat: Row[] = [];
  const updates: WorkUpdate[] = [];
  let chain: RunPart[] = [];
  const flush = () => {
    const notes = chain.filter(directorNote);
    const first = notes[0];
    if (first) updates.push({ key: first.key, parts: chain, notes });
    chain = [];
  };
  for (const row of rows) {
    if (row.kind === "compaction") {
      flush();
      updates.push({ key: row.block.key, parts: [row.block], notes: [] });
      continue;
    }
    if (row.kind !== "run") {
      flush();
      chat.push(row);
      continue;
    }
    const parts: RunPart[] = [];
    for (const p of row.run.parts) {
      if (directorNote(p)) {
        // Legacy notes can start a new action without a turn id. Its tools cannot
        // retroactively turn the preceding reply into commentary.
        const previous = parts.at(-1);
        if (previous?.type === "assistant" && !previous.phase)
          parts[parts.length - 1] = { ...previous, phase: "final" };
        chain.push(p);
        continue;
      }
      if (p.type === "notice" && (p.code === "compaction_started" || p.code === "compacted")) {
        flush();
        updates.push({ key: p.key, parts: [p], notes: [] });
        continue;
      }
      if (traceOnly(p)) {
        if (chain.length) chain.push(p);
      } else if (p.type !== "thinking" && !(p.type === "assistant" && p.phase === "commentary")) flush();
      parts.push(p);
    }
    flush();
    if (
      parts.some(
        (p) =>
          p.type !== "thinking" &&
          (p.type !== "assistant" || !p.complete || !!store.getText(`a:${p.messageId}`).trim()) &&
          (!traceOnly(p) || (!row.run.quiet && callsOf(p).some((c) => c.status === "error"))),
      )
    ) {
      chat.push({ kind: "run", run: { ...row.run, parts, quiet: false } });
    }
  }
  return {
    rows: chat.map(
      (r, i): Row =>
        r.kind !== "run"
          ? r
          : {
              kind: "run",
              run: {
                ...r.run,
                continued: chat[i - 1]?.kind === "run",
                followed: chat[i + 1]?.kind === "run",
              },
            },
    ),
    updates,
  };
}

function RecentActivity({ updates, ctx }: { updates: WorkUpdate[]; ctx: TranscriptContext }) {
  const [open, setOpen] = useState(false);
  const [limit, setLimit] = useState(12);
  if (!updates.length) return null;
  return (
    <section className="min-w-0 rounded-md border border-line bg-sheet text-ui">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-10 w-full items-center gap-2 px-3 text-ink-muted hover:text-ink coarse:min-h-11"
      >
        <ClockIcon className="size-4" aria-hidden="true" />
        Recent activity
        <ChevronDownIcon aria-hidden="true" className={`ml-auto size-4 ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-line p-3">
          {updates
            .slice(-limit)
            .reverse()
            .map(({ key, parts, notes }) => {
              const last = notes.at(-1);
              const first = parts[0];
              if (last)
                return <DirectorActivity key={key} parts={parts} notes={notes} at={last.at} ctx={ctx} />;
              if (first?.type === "notice" && first.code === "compaction")
                return <CompactionDivider key={key} text={first.text} />;
              return first && renderPart(first, ctx);
            })}
          {limit < updates.length && (
            <button type="button" className="py-2 text-primary" onClick={() => setLimit(limit + 12)}>
              Show older activity
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function DirectorActivity({
  parts,
  notes,
  ctx,
  at,
}: {
  parts: (RunPart | Step)[];
  notes: DirectorNote[];
  ctx: TranscriptContext;
  at: string;
}) {
  const calls = parts.flatMap((p) => (p.type === "step" ? p.calls : callsOf(p)));
  const headlines = [
    ...new Set(
      notes
        .map((p) => p.note.summary)
        .filter((text) => !/^\d+ updates? for Director$/.test(text) && text !== "Checking active jobs"),
    ),
  ];
  const failure = /\b(failed|interrupted|could not resume|could not continue)\b/i;
  const priority = (text: string) =>
    failure.test(text) ? 0 : /requested (approval|input)|asked a question/i.test(text) ? 1 : 2;
  headlines.sort((a, b) => priority(a) - priority(b));
  const failed = calls.some((c) => c.status === "error");
  const action =
    directorToolSummary(calls, { highlightsOnly: true }) ?? (failed ? "A check failed" : undefined);
  const shown = headlines.slice(0, action ? 1 : 2);
  const more = headlines.length - shown.length;
  const summary =
    [...shown, action, more ? `+${more} more` : undefined].filter(Boolean).join(" · ") ||
    (calls.length ? "Reviewed active work" : "Reviewed recent updates");
  const [open, setOpen] = useState(false);
  const id = useId();
  const warning = failed || failure.test(headlines[0] ?? "");
  const Icon = warning ? ExclamationTriangleIcon : InformationCircleIcon;
  return (
    <div className="min-w-0 text-ui">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="group/trace-group -mx-2 flex min-h-6 w-[calc(100%+1rem)] items-center gap-2 rounded-sm px-2 text-left hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-11"
      >
        <span aria-hidden="true" className={`${STEP_GLYPH} ${warning ? STEP_TONE.failed : STEP_TONE.done}`}>
          <Icon className="size-3.5" />
        </span>
        <span
          title={summary}
          className={`min-w-0 [overflow-wrap:anywhere] ${open ? "font-medium text-ink" : "line-clamp-2 text-ink-muted group-hover/trace-group:text-ink"}`}
        >
          {summary}
        </span>
        <Time iso={at} className="ml-auto hidden shrink-0 sm:inline" />
        <ChevronDownIcon
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-ink-muted ${open ? "rotate-180" : ""}`}
        />
      </button>
      <div id={id} hidden={!open} className={`mt-1 mb-1 ml-2 border-l-2 border-line pl-4 ${RUN_COLUMN}`}>
        {open &&
          parts.flatMap((p) => (p.type === "step" ? p.parts : [p])).map((part) => renderPart(part, ctx))}
      </div>
    </div>
  );
}

/**
 * A quiet run (director.md section 6): its notes as one line that says nothing needed a reply, and what the agent did
 * under it, folded like any finished run. Several notes open to each one.
 */
function QuietRun({ run, ctx }: { run: Run; ctx: TranscriptContext }) {
  const notes = run.parts.filter(
    (p): p is Extract<RunPart, { type: "systemNote" }> => p.type === "systemNote",
  );
  const folded = useMemo(
    () =>
      foldSteps(
        run.parts.filter((p) => p.type !== "systemNote"),
        { ended: true, textOf: (messageId) => ctx.store.getText(`a:${messageId}`) },
      ),
    [run.parts, ctx.store],
  );
  const total = notes.reduce((n, p) => n + p.count, 0);
  const first = notes[0];
  const latest = notes.at(-1);
  if (!first || !latest) return null;
  const single = notes.length === 1 && total === 1;
  const summary =
    latest.note.kind === "director.events" && !/^\d+ updates? for Director$/.test(latest.note.summary)
      ? latest.note.summary + (single ? "" : ` · ${total - 1} earlier`)
      : `${single ? first.note.summary : `${total} updates`}, handled without a reply`;
  return (
    <div className="min-w-0 sm:pl-8" data-quiet-run>
      <div className={RUN_COLUMN}>
        {single ? (
          <SystemNoteRow
            part={{ ...first, note: { ...first.note, summary } }}
            helperLink={first.note.helper ? jobLink(first.note.helper.jobId, ctx) : undefined}
          />
        ) : (
          <details className="group/quiet py-1 text-ui text-ink-muted">
            <summary className="flex cursor-pointer list-none items-center gap-2">
              <span aria-hidden="true" className={`${STEP_GLYPH} ${STEP_TONE.neutral}`}>
                <InformationCircleIcon className="size-3.5" />
              </span>
              <span className="min-w-0 line-clamp-2 [overflow-wrap:anywhere]" title={summary}>
                {summary}
              </span>
              <Time iso={latest.at} className="shrink-0" />
            </summary>
            <div className="mt-1 flex flex-col pl-7">
              {notes.map((p) => (
                <SystemNoteRow
                  key={p.key}
                  part={p}
                  helperLink={p.note.helper ? jobLink(p.note.helper.jobId, ctx) : undefined}
                />
              ))}
            </div>
          </details>
        )}
        {folded.map((part) => renderPart(part, ctx, false))}
      </div>
    </div>
  );
}

/** Copies the response markdown (reasoning is internal and left out), with a check mark for a moment. */
function CopyResponse({ text }: { text: () => string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      title="Copy response markdown"
      aria-label="Copy response markdown"
      data-find-skip
      onClick={() => {
        writeClipboard(text()).then(
          () => setCopied(true),
          () => {},
        );
      }}
      className="inline-flex size-7 items-center justify-center rounded-sm text-ink-subtle transition-[background-color,color,transform] duration-100 hover:bg-wash hover:text-ink active:scale-[.97] coarse:size-11"
    >
      {copied ? (
        <CheckIcon aria-hidden="true" className="size-3.5 text-accent-deep" />
      ) : (
        <ClipboardDocumentIcon aria-hidden="true" className="size-3.5" />
      )}
    </button>
  );
}

/** A marker where an auto-compaction replaced older messages; click to read the summary. */
function CompactionDivider({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className="flex items-center gap-3">
        <div className="h-px grow bg-line" />
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title={open ? "Hide the summary" : "Show the summary"}
          className="inline-flex h-6 items-center gap-2 rounded-full bg-well px-3 text-micro font-medium text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-primary"
        >
          <ArchiveBoxArrowDownIcon aria-hidden="true" className="size-3.5" />
          Context compacted
          <ChevronDownIcon
            aria-hidden="true"
            className={`size-3 transition-transform duration-200 ${open ? "rotate-180" : ""}`}
          />
        </button>
        <div className="h-px grow bg-line" />
      </div>
      {open ? (
        <div className="mx-auto mt-2 max-w-[72ch] whitespace-pre-wrap break-words rounded-lg bg-well px-4 py-3 text-ui text-ink-muted [overflow-wrap:anywhere]">
          {text}
        </div>
      ) : null}
    </div>
  );
}

/** Ids the notification deep link can point at, for the ring and the scroll. */
function targetsOf(row: Row): string[] {
  switch (row.kind) {
    case "user":
    case "steer":
      return [row.block.messageId];
    case "run":
      return row.run.parts.flatMap((p) =>
        p.type === "assistant"
          ? [p.messageId]
          : p.type === "approval"
            ? [p.approvalId]
            : p.type === "question"
              ? [p.questionId]
              : p.type === "elicitation"
                ? [p.elicitationId]
                : p.type === "request"
                  ? [p.requestId]
                  : callsOf(p).flatMap((c) => (c.approval ? [c.callId, c.approval.approvalId] : [c.callId])),
      );
    default:
      return [];
  }
}

/** The calls that run one of the harness's own sub-agents (Claude Code's), before its job is linked. */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** The harness said it started compacting in this turn and hasn't said it finished. */
function compacting(items: readonly Item[]): boolean {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.type === "user" || it?.type === "steer" || it?.type === "turnEnd") return false;
    if (it?.type !== "notice") continue;
    if (it.code === "compaction_started") return true;
    if (it.code === "compacted" || it.code === "compaction_failed" || it.code === "compaction") return false;
  }
  return false;
}

/** What a run's footer reads from the whole transcript, worked out once for every run. */
interface RunFacts {
  userBefore: string | undefined;
  ratings: Readonly<Record<string, Rating>> | undefined;
  turn: TurnStats | undefined;
}

function runFacts(rows: readonly Row[], snapshot: Snapshot): Map<string, RunFacts> {
  const facts = new Map<string, RunFacts>();
  let user: string | undefined;
  for (const row of rows) {
    if (row.kind === "user") user = row.block.messageId;
    if (row.kind !== "run") continue;
    let last: Extract<Item, { type: "assistant" }> | undefined;
    for (const p of row.run.parts) if (p.type === "assistant") last = p;
    facts.set(row.run.key, {
      userBefore: last ? user : undefined,
      ratings: last ? snapshot.feedback[last.messageId] : undefined,
      turn: last?.turnId ? snapshot.turns[last.turnId] : undefined,
    });
  }
  return facts;
}

const rowKey = (row: Row): string => (row.kind === "run" ? row.run.key : row.block.key);

/** The same part, or a group of the same calls (groups are made again on every change). */
function samePart(a: RunPart, b: RunPart): boolean {
  if (a === b) return true;
  if (a.type !== "toolGroup" || b.type !== "toolGroup") return false;
  return a.key === b.key && a.calls.length === b.calls.length && a.calls.every((c, i) => c === b.calls[i]);
}

function sameRow(a: Row, b: Row): boolean {
  if (a === b) return true;
  if (a.kind === "run" && b.kind === "run") {
    return (
      a.run.key === b.run.key &&
      a.run.turnId === b.run.turnId &&
      a.run.quiet === b.run.quiet &&
      a.run.continued === b.run.continued &&
      a.run.followed === b.run.followed &&
      a.run.parts.length === b.run.parts.length &&
      a.run.parts.every((p, i) => samePart(p, b.run.parts[i] as RunPart))
    );
  }
  if (a.kind === "user" && b.kind === "user") return a.block === b.block && a.following === b.following;
  return a.kind === b.kind && (a as { block: unknown }).block === (b as { block: unknown }).block;
}

interface RowProps {
  row: Row;
  ctx: TranscriptContext;
  hit: boolean;
  targets: string;
  /** There when the transcript first drew, or drawn as the person scrolled up: not news, so it doesn't rise in. */
  fromHistory: boolean;
  turnActive: boolean;
  last: boolean;
  latestAssistantId: string | undefined;
  facts: RunFacts | undefined;
}

/**
 * One row of the transcript. Memoised: a streamed event re-renders the row it changed (and the last run, which
 * follows the turn), not the whole thread.
 */
const TranscriptRow = memo(
  function TranscriptRow({
    row,
    ctx,
    hit,
    targets,
    fromHistory,
    turnActive,
    last,
    latestAssistantId,
    facts,
  }: RowProps) {
    return (
      <m.div
        data-row-key={rowKey(row)}
        variants={rise}
        initial={row.kind === "run" || fromHistory ? false : "hidden"}
        animate="show"
        data-target={targets || undefined}
        aria-label={hit ? "Notification target" : undefined}
        tabIndex={hit ? -1 : undefined}
        className={`transcript-row ${!last && !hit ? "transcript-row-settled " : ""}${hit ? "transcript-row-hit " : ""}outline-none`}
      >
        {row.kind === "user" ? (
          <UserMessage item={row.block} ctx={ctx} following={row.following} />
        ) : row.kind === "steer" ? (
          <SteerMessage item={row.block} spaceId={ctx.actions.spaceId} />
        ) : row.kind === "compaction" ? (
          <CompactionDivider text={row.block.text} />
        ) : row.kind === "jobEvent" ? (
          <p className="mx-auto max-w-[72ch] text-center text-ui text-ink-muted">
            {row.block.text}
            {row.block.at ? (
              <>
                {" "}
                <Time iso={row.block.at} />
              </>
            ) : null}
          </p>
        ) : row.run.quiet ? (
          <QuietRun run={row.run} ctx={ctx} />
        ) : (
          <AgentRun
            run={row.run}
            ctx={ctx}
            turnActive={turnActive}
            last={last}
            latestAssistantId={latestAssistantId}
            userBefore={facts?.userBefore}
            ratings={facts?.ratings}
            turn={facts?.turn}
          />
        )}
      </m.div>
    );
  },
  (a, b) =>
    sameRow(a.row, b.row) &&
    a.ctx === b.ctx &&
    a.hit === b.hit &&
    a.targets === b.targets &&
    a.turnActive === b.turnActive &&
    a.last === b.last &&
    a.latestAssistantId === b.latestAssistantId &&
    a.facts?.userBefore === b.facts?.userBefore &&
    a.facts?.ratings === b.facts?.ratings &&
    a.facts?.turn === b.facts?.turn,
);

/**
 * The transcript: events folded into the person's bubbles and the agent's runs (reasoning, grouped tool calls,
 * replies, approvals, surfaces, notices), as v1 drew them. Streamed text subscribes by message id, so only the
 * message that is growing re-renders. A long thread draws its latest rows first and more as the person scrolls up,
 * loading older pages of `history` before they reach the top (useRowWindow).
 */
export function TranscriptView({
  workTarget,
  snapshot,
  ctx,
  history,
  all,
  reveal,
}: {
  workTarget?: HTMLDivElement | null | undefined;
  snapshot: Snapshot;
  ctx: TranscriptContext;
  /** The thread's older pages; without it, the snapshot is all there is. */
  history?: ThreadHistory | undefined;
  /** Draw every row held (find in the thread, coming back scrolled up). */
  all?: boolean | undefined;
  /** A message, call or request id whose row must be drawn (a notification's target). */
  reveal?: string | null | undefined;
}) {
  const { answersPinned, responder, requestHost } = ctx;
  const blocks = useMemo(
    () =>
      groupItems(snapshot.items, (i) => answersPinned === true && isPendingForYou(i, responder, requestHost)),
    [snapshot.items, answersPinned, responder, requestHost],
  );
  const turnLive = ctx.turnActive ?? snapshot.turnActive;
  const { rows, updates } = useMemo(() => {
    const quiet = quietRuns(toRows(blocks), (id) => ctx.store.getText(`a:${id}`), turnLive, !!ctx.mergeRuns);
    return ctx.mergeRuns
      ? directorTimeline(mergeRuns(quiet, !!ctx.expandEdits), ctx.store)
      : { rows: quiet, updates: [] };
  }, [blocks, ctx.store, turnLive, ctx.mergeRuns, ctx.expandEdits]);
  const keys = useMemo(() => rows.map(rowKey), [rows]);
  const targets = useMemo(() => rows.map((r) => targetsOf(r).join(" ")), [rows]);
  const facts = useMemo(() => runFacts(rows, snapshot), [rows, snapshot]);
  const latestAssistantId = useMemo(
    () => [...snapshot.items].reverse().find((i) => i.type === "assistant")?.messageId,
    [snapshot.items],
  );
  const revealAt = useMemo(
    () => (reveal ? targets.findIndex((t) => t.split(" ").includes(reveal)) : -1),
    [reveal, targets],
  );
  const win = useRowWindow(keys, {
    fillViewport: ctx.mergeRuns,
    missingConversation:
      ctx.mergeRuns &&
      !rows.some(
        (row) =>
          row.kind === "user" ||
          (row.kind === "run" &&
            row.run.parts.some(
              (p) =>
                p.type === "assistant" &&
                p.complete &&
                !p.interim &&
                ctx.store.getText(`a:${p.messageId}`).trim(),
            )),
      ),
    all,
    reveal: revealAt >= 0 ? revealAt : undefined,
    history,
  });
  // Rows there when the transcript first draws are where the person arrives, not news: only later ones rise in.
  // (No exit animation, so a row that goes, or is regrouped into another, leaves at once and nothing shifts later.)
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
  }, []);
  const lastRunIndex = rows.reduce((at, r, i) => (r.kind === "run" ? i : at), -1);
  const tail = blocks.at(-1);
  const active = ctx.turnActive ?? snapshot.turnActive;
  // A card waiting for the person speaks in the heartbeat's place, unless the job says it is running again: one left
  // unanswered never hides that the agent works.
  const waiting =
    snapshot.status !== "running" &&
    snapshot.items.some(
      (i) => (i.type === "approval" || i.type === "question" || i.type === "elicitation") && !i.resolved,
    );
  const streaming =
    (tail?.type === "assistant" && !tail.complete) || (tail?.type === "thinking" && !tail.complete);
  const heartbeat = !ctx.mergeRuns && active && !waiting && !streaming;
  const background = !active && ctx.background?.items.length ? ctx.background : undefined;
  const runningTool = tail?.type === "tool" && tail.status === "running" ? tail.category : undefined;
  const groupTail =
    tail?.type === "toolGroup" && tail.calls.some((c) => c.status === "running") ? tail.category : undefined;
  const doing =
    snapshot.status === "starting"
      ? `Starting ${ctx.harnessLabel}`
      : compacting(snapshot.items)
        ? "Compacting the conversation"
        : tail?.type === "tool" &&
            tail.status === "running" &&
            (tail.childJobId || SUBAGENT_TOOLS.has(tail.name))
          ? "Waiting for the sub-agent"
          : undefined;
  return (
    <div
      role="log"
      aria-label="Transcript"
      aria-live="polite"
      aria-relevant="additions"
      className="flex flex-col gap-6"
    >
      {workTarget && createPortal(<RecentActivity updates={updates} ctx={ctx} />, workTarget)}
      <div ref={win.sentinel} aria-hidden="true" className="h-px -mb-6" />
      {win.more ? (
        <div className="-mb-2 flex justify-center">
          <button
            type="button"
            onClick={win.showMore}
            disabled={win.loading && win.start === 0}
            className="inline-flex h-7 items-center rounded-full bg-well px-3 text-micro font-medium text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60"
          >
            {win.loading && win.start === 0 ? "Loading earlier messages…" : "Show earlier messages"}
          </button>
        </div>
      ) : null}
      <div ref={win.box} className="flex flex-col gap-6">
        <LoadWholeContext.Provider value={history?.loadWhole ?? null}>
          {rows.slice(win.start).map((row, n) => {
            const i = win.start + n;
            const ids = targets[i] ?? "";
            return (
              <TranscriptRow
                key={keys[i]}
                row={row}
                ctx={ctx}
                hit={ctx.target ? ids.split(" ").includes(ctx.target) : false}
                targets={ids}
                fromHistory={!mounted.current || i < win.previousStart}
                turnActive={snapshot.turnActive}
                last={i === lastRunIndex}
                latestAssistantId={latestAssistantId}
                facts={row.kind === "run" ? facts.get(row.run.key) : undefined}
              />
            );
          })}
        </LoadWholeContext.Provider>
      </div>
      {/* Regular jobs reserve a heartbeat row. Director shows progress in its composer. */}
      {!ctx.mergeRuns || background ? (
        <div
          className={`-mt-3 shrink-0 sm:pl-8 ${background ? "min-h-7" : "h-7"}`}
          aria-hidden={!heartbeat && !background}
        >
          {heartbeat ? (
            <ThinkingIndicator category={runningTool ?? groupTail} label={doing} />
          ) : background ? (
            <BackgroundWait items={background.items} open={background.open} onStop={background.onStop} />
          ) : null}
        </div>
      ) : null}
      {snapshot.modelLoading && !ctx.mergeRuns ? (
        <QuietLine icon={CubeIcon}>
          Loading {snapshot.modelLoading.model} on {snapshot.modelLoading.node}
          {snapshot.modelLoading.progress !== undefined
            ? `, ${Math.round(snapshot.modelLoading.progress * 100)}%`
            : snapshot.modelLoading.queuePosition !== undefined
              ? `, position ${snapshot.modelLoading.queuePosition} in the queue`
              : ""}
          .
        </QuietLine>
      ) : null}
      {snapshot.plan?.length ? <PlanList plan={snapshot.plan} /> : null}
    </div>
  );
}
