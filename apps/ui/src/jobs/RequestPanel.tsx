import {
  ChatBubbleBottomCenterTextIcon,
  ChatBubbleLeftEllipsisIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ClipboardDocumentListIcon,
  CommandLineIcon,
  PuzzlePieceIcon,
  QuestionMarkCircleIcon,
  ShieldExclamationIcon,
} from "@heroicons/react/24/outline";
import { type ApprovalOption, toolPermissionPresentation } from "@turnpanel/api";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";
import { AppIcon } from "../apps/AppIcon";
import { requestComposerFocus } from "../composer/focus";
import { Button, field, IconButton } from "../design/button";
import { Outcome } from "../design/kit";
import { m } from "../motion";
import { isReject, type Responder } from "./Approvals";
import { DiffView } from "./DiffView";
import { ElicitationActions, ElicitationBody, elicitationLabel, useElicitationAnswer } from "./Elicitation";
import { MessageMarkdown } from "./markdown";
import { cleanApprovalTitle, QuietLine } from "./QuietLine";
import {
  AppAsks,
  AutomationFacts,
  CleanupItems,
  type CleanupRequest,
  cleanupCount,
  cleanupTitle,
  DirectorAsks,
  type DirectorRequest,
  directorAllow,
  directorQuestion,
  type RequestHost,
} from "./RequestCard";
import { ToolLabel } from "./ToolLabel";
import type { Item, ToolCall } from "./transcript";

export type Pending = Extract<Item, { type: "approval" | "question" | "elicitation" | "request" }>;
type Elicitation = Extract<Item, { type: "elicitation" }>;
type Approval = Extract<Item, { type: "approval" }>;
type Question = Extract<Item, { type: "question" }>;
type Request = Extract<Item, { type: "request" }>;

/**
 * One thing the panel asks at a time: an approval, a request, or the questions a harness asked together (one
 * `AskUserQuestion` call), which are answered together.
 */
export type Prompt =
  | { kind: "approval"; key: string; item: Approval }
  | { kind: "questions"; key: string; items: Question[] }
  | { kind: "request"; key: string; item: Request }
  | { kind: "elicitation"; key: string; item: Elicitation };

/** Whether this unanswered approval, question or request is this person's to answer (and so is shown to them here). */
export function isPendingForYou(item: Item, responder: Responder, host: RequestHost): item is Pending {
  if (item.type === "approval") return !item.resolved && responder.mayAnswer(item.forPerson);
  if (item.type === "question" || item.type === "elicitation") return !item.resolved && responder.mayAnswer();
  if (item.type === "request") {
    if (item.resolved || item.request.kind === "worker_need") return false;
    if (item.request.kind === "job_cleanup") return host.mayCleanup;
    if (item.request.kind === "director_confirm") return responder.mayAnswer();
    return item.request.kind === "app_install" ? host.mayInstall : item.request.runAs.id === host.personId;
  }
  return false;
}

/**
 * What waits on this person: the unanswered approvals, questions and requests they can answer themselves, in the
 * order the job asked. Ones only someone else can answer stay in the chat alone.
 */
export function pendingForYou(items: readonly Item[], responder: Responder, host: RequestHost): Pending[] {
  return items.filter((i): i is Pending => isPendingForYou(i, responder, host));
}

/** The pending items as prompts: questions sharing a `groupId` become one prompt, keyed by its first question. */
export function promptsOf(pending: readonly Pending[]): Prompt[] {
  const out: Prompt[] = [];
  const groups = new Map<string, Question[]>();
  for (const item of pending) {
    if (item.type === "approval") out.push({ kind: "approval", key: item.key, item });
    else if (item.type === "request") out.push({ kind: "request", key: item.key, item });
    else if (item.type === "elicitation") out.push({ kind: "elicitation", key: item.key, item });
    else {
      const group = item.groupId ? groups.get(item.groupId) : undefined;
      if (group) {
        group.push(item);
        continue;
      }
      const items = [item];
      if (item.groupId) groups.set(item.groupId, items);
      out.push({ kind: "questions", key: item.key, items });
    }
  }
  return out;
}

/** The ids a notification may point at for this prompt: an approval's, a request's, or any of its questions'. */
function idsOf(prompt: Prompt): string[] {
  if (prompt.kind === "approval") return [prompt.item.approvalId];
  if (prompt.kind === "request") return [prompt.item.requestId];
  if (prompt.kind === "elicitation") return [prompt.item.elicitationId];
  return prompt.items.map((q) => q.questionId);
}

/**
 * What takes the composer's place (ticket #63): the request while one waits on this person, the composer
 * otherwise, and the composer with a reminder strip once they chose to reply instead. "Reply instead" holds only
 * for the requests open when it was chosen (`replyingOver`, their keys): a new one brings the panel back.
 */
export type Slot = "composer" | "request" | "reply";

export function slotFor(prompts: readonly Prompt[], replyingOver: string | null): Slot {
  if (prompts.length === 0) return "composer";
  return replyingOver !== null && replyingOver === keysOf(prompts) ? "reply" : "request";
}

/**
 * The prompts answered from this page, left out at once: the event recording the answer comes a moment later, and
 * until then a second press could answer twice and the composer would stay away.
 */
export function useAnswered(prompts: readonly Prompt[]): { open: Prompt[]; answered: (key: string) => void } {
  const [done, setDone] = useState<ReadonlySet<string>>(() => new Set());
  return {
    open: prompts.filter((p) => !done.has(p.key)),
    answered: (key) => setDone((now) => new Set([...now, key])),
  };
}

export function keysOf(prompts: readonly Prompt[]): string {
  return prompts.map((p) => p.key).join(" ");
}

/** What the panel's eyebrow calls one: what kind of thing is being asked. */
function kindOf(prompt: Prompt): { label: string; icon: typeof ShieldExclamationIcon } {
  if (prompt.kind === "approval")
    return prompt.item.plan
      ? { label: "Plan approval", icon: ClipboardDocumentListIcon }
      : { label: "Permission request", icon: ShieldExclamationIcon };
  if (prompt.kind === "questions")
    return {
      label: prompt.items.length > 1 ? `${prompt.items.length} questions` : "Question",
      icon: QuestionMarkCircleIcon,
    };
  if (prompt.kind === "elicitation")
    return {
      label: `${elicitationLabel(prompt.item)}: ${prompt.item.server}`,
      icon: ChatBubbleBottomCenterTextIcon,
    };
  if (prompt.item.request.kind === "job_cleanup") return { label: "Left open", icon: CommandLineIcon };
  if (prompt.item.request.kind === "director_confirm")
    return { label: "Director request", icon: ShieldExclamationIcon };
  if (prompt.item.request.kind === "app_install")
    return {
      label: prompt.item.request.updated ? "Update request" : "Install request",
      icon: PuzzlePieceIcon,
    };
  return { label: "Consent request", icon: ShieldExclamationIcon };
}

/**
 * The chat's record of a request waiting in the panel: one quiet line where it was asked, instead of a second
 * card. Once it is answered, the card's own quiet line (the outcome) takes its place.
 */
export function PendingLine({ item }: { item: Pending }) {
  const icon =
    item.type === "approval"
      ? item.plan
        ? ClipboardDocumentListIcon
        : ShieldExclamationIcon
      : item.type === "question"
        ? QuestionMarkCircleIcon
        : item.type === "elicitation"
          ? ChatBubbleBottomCenterTextIcon
          : item.request.kind === "job_cleanup"
            ? CommandLineIcon
            : item.request.kind === "app_install"
              ? PuzzlePieceIcon
              : ShieldExclamationIcon;
  const text =
    item.type === "approval"
      ? `${cleanApprovalTitle(item.title)}: waiting for your answer below.`
      : item.type === "question"
        ? `${item.text} Waiting for your answer below.`
        : item.type === "elicitation"
          ? `${item.server}: ${item.message} Waiting for your answer below.`
          : item.request.kind === "worker_need"
            ? `Requested ${item.request.need.name}`
            : item.request.kind === "job_cleanup"
              ? `This job left ${cleanupCount(item.request.items)} open: close or keep ${item.request.items.length === 1 ? "it" : "them"} below.`
              : item.request.kind === "director_confirm"
                ? `${item.request.summary.replace(/[.]$/, "")}. Waiting for your decision below.`
                : item.request.kind === "app_install"
                  ? `"${item.request.name}" ${item.request.updated ? "update" : "install"}: waiting for your decision below.`
                  : `"${item.request.name}" to run as you: waiting for your decision below.`;
  return (
    <QuietLine icon={icon} tone="warning">
      {text}
    </QuietLine>
  );
}

const errorOf = (e: unknown) =>
  e instanceof Error ? e : new Error("The answer didn't go through. Try again.");

/** The composer's own column: the same width, side padding and bottom safe area, so the swap never moves the edges. */
export const SLOT_COLUMN =
  "mx-auto w-full min-w-0 max-w-[860px] pl-[max(0.875rem,env(safe-area-inset-left))] pr-[max(0.875rem,env(safe-area-inset-right))] md:px-6";

/** Is focus somewhere a new request may take it from: nowhere, the slot itself, or the transcript. */
function focusIsFree(slot: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  if (slot?.contains(active)) return true;
  return (
    active.closest("[data-job-page]") !== null &&
    active.closest("input, textarea, [contenteditable]") === null
  );
}

/**
 * The request in the composer's place (ticket #63, replacing the card pinned at the composer's right edge from
 * tickets #43 and #48). One panel at the bottom of the chat, as wide as the composer: an eyebrow with what kind of
 * thing is asked, "Reply instead" and, when several wait, "1 of 3" with previous and next; then the request's own
 * content, which scrolls; then its actions, pinned below the content so they never scroll away. It grows with its
 * content up to the chat's full height (`limitTop`: the top edge it may reach) and no further.
 */
export function RequestPanel({
  prompts,
  items,
  responder,
  requestHost,
  harnessLabel,
  permissionControl,
  focusId,
  limitTop,
  onReplyInstead,
  onAnswered,
}: {
  prompts: readonly Prompt[];
  /** The transcript, for the call an approval is about (its diff preview). */
  items: readonly Item[];
  responder: Responder;
  requestHost: RequestHost;
  harnessLabel: string;
  permissionControl?: ReactNode;
  /** The approval, question or request a notification pointed at: shown first. */
  focusId?: string | null | undefined;
  /** The highest the panel may reach, in viewport pixels from the top (the bottom of the job's header). */
  limitTop?: RefObject<HTMLElement | null> | undefined;
  /** Shows the composer instead; absent where a message can't be sent. */
  onReplyInstead?: (() => void) | undefined;
  /** An answer from here went through: the prompt should leave at once (`useAnswered`). */
  onAnswered: (key: string) => void;
}) {
  const open = prompts;
  const [shownKey, setShownKey] = useState<string | null>(() =>
    focusId ? (prompts.find((p) => idsOf(p).includes(focusId))?.key ?? null) : null,
  );
  const lastIndex = useRef(0);
  const slot = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const maxHeight = useMaxHeight(slot, limitTop);
  const headingId = useId();

  // A notification opened while the panel is up: show what it points at, once, then leave paging to the person.
  const followed = useRef(focusId);
  useEffect(() => {
    if (!focusId || followed.current === focusId) return;
    const hit = prompts.find((p) => idsOf(p).includes(focusId));
    if (!hit) return;
    followed.current = focusId;
    setShownKey(hit.key);
  }, [focusId, prompts]);

  const found = shownKey ? open.findIndex((p) => p.key === shownKey) : -1;
  const index = open.length === 0 ? 0 : found >= 0 ? found : Math.min(lastIndex.current, open.length - 1);
  lastIndex.current = index;
  const shown = open[index];

  // Focus moves to the request when it arrives or the next one takes its place, unless the person is typing elsewhere.
  useEffect(() => {
    if (!shown) return;
    if (focusIsFree(slot.current)) heading.current?.focus({ preventScroll: true });
  }, [shown?.key]);

  // Leaving with focus inside (the last one answered): hand it back to the composer, except on touch, where that
  // would raise the keyboard unasked.
  useEffect(
    () => () => {
      const coarse = window.matchMedia?.("(pointer: coarse)").matches === true;
      if (!coarse && slot.current?.contains(document.activeElement)) requestComposerFocus();
    },
    [],
  );

  if (!shown) return null;
  const go = (to: number) => {
    const next = (to + open.length) % open.length;
    setShownKey(open[next]?.key ?? null);
  };
  const kind = kindOf(shown);
  const KindIcon = kind.icon;

  const eyebrow = (
    <div className="flex min-h-10 shrink-0 items-center gap-2 pt-2.5 pr-2 pl-4 coarse:min-h-14">
      <span className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-[color-mix(in_oklab,var(--color-warning)_34%,transparent)] bg-[color-mix(in_oklab,var(--color-warning)_13%,transparent)] px-2.5 py-0.5 text-micro font-semibold text-warning-ink">
        <KindIcon aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="truncate">{kind.label}</span>
      </span>
      <span className="min-w-0 flex-1 truncate text-micro font-normal text-ink-subtle max-sm:hidden">
        {harnessLabel} is waiting
      </span>
      {onReplyInstead ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={onReplyInstead}
          title="Write a message instead. This request stays open."
        >
          <ChatBubbleLeftEllipsisIcon aria-hidden="true" className="size-4" />
          <span className="max-sm:sr-only">Reply instead</span>
        </Button>
      ) : null}
      {open.length > 1 ? (
        <nav aria-label="Waiting requests" className="flex shrink-0 items-center text-micro text-ink-muted">
          <IconButton
            label="Previous request"
            className="!size-8 coarse:!size-11"
            onClick={() => go(index - 1)}
          >
            <ChevronLeftIcon aria-hidden="true" className="size-4" />
          </IconButton>
          <span className="min-w-12 text-center font-mono tabular-nums">
            {index + 1} of {open.length}
          </span>
          <IconButton label="Next request" className="!size-8 coarse:!size-11" onClick={() => go(index + 1)}>
            <ChevronRightIcon aria-hidden="true" className="size-4" />
          </IconButton>
        </nav>
      ) : null}
    </div>
  );

  const common = { headingId, heading, eyebrow, onDone: () => onAnswered(shown.key) };
  return (
    <div
      ref={slot}
      data-request-slot
      className={`${SLOT_COLUMN} pt-2 pb-[calc(0.875rem+var(--safe-bottom,0px))] md:pb-[calc(1rem+var(--safe-bottom,0px))]`}
    >
      <m.section
        key={shown.key}
        role="region"
        aria-labelledby={headingId}
        data-request-panel
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 240, damping: 28 }}
        style={{ maxHeight }}
        className="prism-approval flex max-h-[min(78dvh,48rem)] min-h-0 flex-col overflow-hidden rounded-lg"
      >
        {/* Said once when a request arrives; the heading it focuses says the rest. */}
        <p aria-live="polite" className="sr-only">
          {open.length > 1 ? `${open.length} requests waiting for you. ` : ""}
          {harnessLabel} needs your answer.
        </p>
        {shown.kind === "approval" ? (
          <ApprovalPrompt
            {...common}
            item={shown.item}
            call={callOf(items, shown.item.callId)}
            responder={responder}
            permissionControl={permissionControl}
          />
        ) : shown.kind === "questions" ? (
          <QuestionsPrompt {...common} items={shown.items} responder={responder} />
        ) : shown.kind === "elicitation" ? (
          <ElicitationPrompt {...common} item={shown.item} responder={responder} />
        ) : (
          <RequestPrompt {...common} item={shown.item} host={requestHost} />
        )}
      </m.section>
    </div>
  );
}

/**
 * The panel's height limit: from the slot's bottom up to `limitTop`'s bottom edge (the job's header), less a small
 * gap, followed as the window, the keyboard or the header changes. Undefined until measured: the class's cap holds.
 */
function useMaxHeight(
  slot: RefObject<HTMLElement | null>,
  limitTop: RefObject<HTMLElement | null> | undefined,
): number | undefined {
  const [max, setMax] = useState<number | undefined>(undefined);
  useLayoutEffect(() => {
    const measure = () => {
      const top = limitTop?.current?.getBoundingClientRect().bottom;
      const el = slot.current;
      if (top === undefined || !el) return;
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const padding =
        el.getBoundingClientRect().height - (el.firstElementChild?.getBoundingClientRect().height ?? 0);
      const next = Math.floor(viewport - top - padding - 8);
      if (next > 160) setMax(next);
    };
    measure();
    const vv = window.visualViewport;
    window.addEventListener("resize", measure);
    vv?.addEventListener("resize", measure);
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : undefined;
    if (limitTop?.current) ro?.observe(limitTop.current);
    return () => {
      window.removeEventListener("resize", measure);
      vv?.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, [slot, limitTop]);
  return max;
}

function callOf(items: readonly Item[], callId: string | undefined): ToolCall | undefined {
  if (!callId) return undefined;
  return items.find((i): i is ToolCall => i.type === "tool" && i.callId === callId);
}

type Diff = NonNullable<ToolCall["diff"]>[number];

/** What a call is about to change, read from its input before it runs (an edit's old and new text, a new file). */
export function previewDiff(call: ToolCall | undefined): Diff[] {
  if (!call || typeof call.input !== "object" || call.input === null) return [];
  const input = call.input as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  const path = text(input.file_path) ?? text(input.path) ?? call.locations[0]?.path;
  if (!path) return [];
  const before = text(input.old_string);
  const after = text(input.new_string) ?? text(input.content);
  if (Array.isArray(input.edits)) {
    return input.edits.flatMap((e) => {
      if (typeof e !== "object" || e === null) return [];
      const edit = e as Record<string, unknown>;
      const b = text(edit.old_string);
      const a = text(edit.new_string);
      return a === undefined && b === undefined ? [] : [{ path, before: b, after: a }];
    });
  }
  if (after === undefined) return [];
  return [{ path, before, after }];
}

interface PromptProps {
  headingId: string;
  heading: RefObject<HTMLHeadingElement | null>;
  eyebrow: ReactNode;
  /** Called once the answer went through: the panel moves on at once. */
  onDone: () => void;
}

/** The parts every prompt shares: the eyebrow, a heading, a body that scrolls, and actions pinned below it. */
function PromptFrame({
  headingId,
  heading,
  eyebrow,
  title,
  children,
  actions,
  error,
  onKeyDown,
}: Omit<PromptProps, "onDone"> & {
  title: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
  error?: Error | null;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the keys are shortcuts for the controls inside, which keep their own.
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {eyebrow}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-1 pb-3">
        <h2
          ref={heading}
          id={headingId}
          tabIndex={-1}
          className="font-display text-body font-semibold text-ink [overflow-wrap:anywhere] focus:outline-none sm:text-h3"
        >
          {title}
        </h2>
        {children ? <div className="mt-3 flex flex-col gap-3">{children}</div> : null}
      </div>
      <div className="shrink-0 px-4 pt-2 pb-3.5">
        {error ? (
          <div className="pb-2">
            <Outcome error={error} />
          </div>
        ) : null}
        {actions}
      </div>
    </div>
  );
}

/**
 * Actions in a row, the primary last at the right; on a phone a two-column grid with the primary across the bottom,
 * under the thumb.
 */
const ACTIONS =
  "grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-end [&>*]:coarse:h-11";
const PRIMARY_LAST = "col-span-2 max-sm:order-last";

function ApprovalPrompt({
  item,
  call,
  responder,
  permissionControl,
  onDone,
  ...frame
}: PromptProps & {
  item: Approval;
  call: ToolCall | undefined;
  responder: Responder;
  permissionControl?: ReactNode;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  const denyRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const reject = item.options.filter(isReject);
  const once = item.options.find((o) => o.kind === "allow_once");
  const always = item.options.filter((o) => o.kind === "allow_always");
  const firstReject = reject[0];
  const withNote = reject.find((o) => o.feedback);
  const diffs = item.plan ? [] : item.diff?.length ? item.diff : previewDiff(call);
  // A harness that says what is asked in parts (job-events.md): the command or arguments in a code block, the
  // folder and path as quiet meta, and `detail` only as the reason.
  const parts = item.command !== undefined || item.arguments !== undefined || item.path !== undefined;

  useEffect(() => {
    if (writing) noteRef.current?.focus();
  }, [writing]);

  const answer = async (option: ApprovalOption, feedback?: string) => {
    setPending(option.id);
    setError(null);
    try {
      await responder.respond({
        requestId: item.approvalId,
        optionId: option.id,
        ...(feedback ? { answer: feedback } : {}),
      });
      onDone();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(null);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Esc never decides: it brings focus to the safe way out (Deny), or closes the note.
    if (e.key === "Escape") {
      e.preventDefault();
      if (writing) setWriting(false);
      denyRef.current?.focus();
    }
  };

  const detail = item.detail.trim();
  const [lead, ...rest] = detail.split("\n");
  const busy = pending !== null;
  const permission = call ? toolPermissionPresentation(call) : undefined;
  return (
    <PromptFrame
      {...frame}
      title={
        permission && permission.source !== "native" ? (
          <ToolLabel presentation={permission} />
        ) : (
          cleanApprovalTitle(item.title)
        )
      }
      error={error}
      onKeyDown={onKeyDown}
      actions={
        writing && withNote ? (
          <form
            className={ACTIONS}
            onSubmit={(e) => {
              e.preventDefault();
              if (note.trim()) void answer(withNote, note.trim());
            }}
          >
            <Button variant="ghost" disabled={busy} onClick={() => setWriting(false)}>
              Back
            </Button>
            <Button type="submit" variant="primary" className={PRIMARY_LAST} disabled={busy || !note.trim()}>
              {item.plan ? "Send feedback" : "Deny and send"}
            </Button>
          </form>
        ) : (
          <div className={ACTIONS}>
            {firstReject ? (
              <Button
                ref={denyRef}
                variant="neutral"
                disabled={busy}
                onClick={() => void answer(firstReject)}
              >
                {firstReject.label}
              </Button>
            ) : null}
            {reject.slice(1).map((o) => (
              <Button key={o.id} variant="ghost" disabled={busy} onClick={() => void answer(o)}>
                {o.label}
              </Button>
            ))}
            {always.map((o) => (
              <Button key={o.id} variant="neutral" disabled={busy} onClick={() => void answer(o)}>
                {o.label}
              </Button>
            ))}
            {once ? (
              <Button
                variant="primary"
                className={`prism-btn-warm ${(reject.length + always.length) % 2 === 0 ? PRIMARY_LAST : ""}`}
                disabled={busy}
                onClick={() => void answer(once)}
              >
                {pending === once.id ? "Allowing" : once.label}
              </Button>
            ) : null}
          </div>
        )
      }
    >
      {item.plan && detail ? (
        <div className="rounded-md bg-well px-4 py-3">
          <MessageMarkdown>{detail}</MessageMarkdown>
        </div>
      ) : parts ? (
        <ApprovalParts item={item} diffs={diffs} />
      ) : diffs.length ? (
        <>
          {diffs.map((d, i) => (
            <DiffView key={i} diff={d} tall />
          ))}
          {rest.length ? (
            <p className="text-ui text-ink-muted [overflow-wrap:anywhere]">{rest.join("\n")}</p>
          ) : null}
        </>
      ) : detail ? (
        <>
          <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-well px-4 py-3 font-mono text-ui leading-relaxed text-ink">
            {lead}
          </pre>
          {rest.length ? (
            <p className="whitespace-pre-wrap text-ui text-ink-muted [overflow-wrap:anywhere]">
              {rest.join("\n")}
            </p>
          ) : null}
        </>
      ) : null}
      {item.forPerson ? (
        <p className="text-ui text-ink-muted">It involves your own sign-in, so only you can answer it.</p>
      ) : null}
      {!item.plan ? permissionControl : null}
      {responder.settingsHref && !item.plan ? (
        <p className="text-micro text-ink-subtle">
          Asked because of this job's permission mode.{" "}
          <Link to={responder.settingsHref} className="underline underline-offset-2 hover:text-ink">
            Permission settings
          </Link>
        </p>
      ) : null}
      {withNote && !writing ? (
        <Button
          size="sm"
          variant="ghost"
          className="-ml-3 self-start"
          disabled={busy}
          onClick={() => setWriting(true)}
        >
          <ChatBubbleBottomCenterTextIcon aria-hidden="true" className="size-4" />
          {item.plan ? "Give feedback" : "Deny with a note"}
        </Button>
      ) : null}
      {writing && withNote ? (
        <label className="flex flex-col gap-2">
          <span className="text-ui font-medium">
            {item.plan ? "What should change in the plan?" : "Tell it what to do instead"}
          </span>
          <textarea
            ref={noteRef}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && note.trim()) {
                e.preventDefault();
                void answer(withNote, note.trim());
              }
            }}
            rows={3}
            className={`${field} h-auto min-h-24 resize-y py-2 leading-relaxed`}
            placeholder={item.plan ? "Keep planning, and…" : "Don't run that. Instead…"}
          />
        </label>
      ) : null}
    </PromptFrame>
  );
}

const CODE =
  "overflow-x-auto whitespace-pre-wrap break-words rounded-sm border border-line bg-frame px-3.5 py-2.5 font-mono text-ui leading-relaxed text-ink [tab-size:4]";

/** An approval's command, path, change and arguments, each where a person looks for it (ticket #80). */
function ApprovalParts({ item, diffs }: { item: Approval; diffs: Diff[] }) {
  const detail = item.detail.trim();
  const fileAction =
    item.action === "edit" || item.action === "write" || item.action === "delete" || item.action === "read";
  return (
    <>
      {item.command ? <pre className={CODE}>{item.command}</pre> : null}
      {item.cwd ? (
        <p className="text-micro text-ink-subtle [overflow-wrap:anywhere]">
          In <span className="font-mono">{item.cwd}</span>
        </p>
      ) : null}
      {item.path && !diffs.length && (fileAction || !item.command) ? (
        <p className="font-mono text-ui text-ink [overflow-wrap:anywhere]">{item.path}</p>
      ) : null}
      {diffs.map((d, i) => (
        <DiffView key={i} diff={d} tall />
      ))}
      {item.arguments ? <pre className={CODE}>{item.arguments}</pre> : null}
      {detail ? (
        <p className="whitespace-pre-wrap text-ui text-ink-muted [overflow-wrap:anywhere]">{detail}</p>
      ) : null}
    </>
  );
}

/** One question's answer as it is being given: the picked choices and the "Other" text. */
interface Draft {
  picked: string[];
  other: string;
  /** "Other" is the picked one (single choice). */
  otherOn: boolean;
}

const emptyDraft: Draft = { picked: [], other: "", otherOn: false };

/** The answer a draft gives: one choice or the other text; for multi-select, all of them joined with ", ". */
export function answerOf(q: Question, d: Draft): string {
  const other = d.other.trim();
  const choices = q.choices ?? [];
  if (choices.length === 0) return other;
  if (q.multiSelect) {
    const picked = choices.filter((c) => d.picked.includes(c));
    return [...picked, ...(d.otherOn && other ? [other] : [])].join(", ");
  }
  if (d.otherOn) return other;
  return d.picked[0] ?? "";
}

function QuestionsPrompt({
  items,
  responder,
  onDone,
  ...frame
}: PromptProps & { items: Question[]; responder: Responder }) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const draftOf = (q: Question) => drafts[q.questionId] ?? emptyDraft;
  const set = (q: Question, next: Partial<Draft>) =>
    setDrafts((now) => ({ ...now, [q.questionId]: { ...(now[q.questionId] ?? emptyDraft), ...next } }));
  const answers = items.map((q) => answerOf(q, draftOf(q)));
  const ready = answers.filter(Boolean).length;
  const complete = ready === items.length;
  const single = items.length === 1 ? items[0] : undefined;

  const submit = async () => {
    if (!complete || pending) return;
    setPending(true);
    setError(null);
    try {
      // The harness takes the answers of questions asked together once the last is in.
      for (const [i, q] of items.entries())
        await responder.respond({ requestId: q.questionId, answer: answers[i] ?? "" });
      onDone();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(false);
    }
  };

  return (
    <PromptFrame
      {...frame}
      title={single ? single.text : "A few questions before it goes on"}
      error={error}
      onKeyDown={(e) => {
        const typing = (e.target as HTMLElement).closest("input, textarea") !== null;
        if (e.key === "Enter" && !e.shiftKey && !typing && complete) {
          e.preventDefault();
          void submit();
        }
      }}
      actions={
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 text-micro text-ink-subtle">
            {items.length > 1
              ? `${ready} of ${items.length} answered`
              : single?.multiSelect
                ? "Pick any that apply"
                : null}
          </span>
          <Button
            variant="primary"
            className="max-sm:flex-1"
            disabled={!complete || pending}
            onClick={() => void submit()}
          >
            {pending ? "Sending" : items.length > 1 ? "Send answers" : "Answer"}
          </Button>
        </div>
      }
    >
      {items.map((q, i) => (
        <QuestionField
          key={q.questionId}
          question={q}
          number={items.length > 1 ? i + 1 : undefined}
          draft={draftOf(q)}
          onChange={(next) => set(q, next)}
          onSubmit={() => void submit()}
          disabled={pending}
        />
      ))}
    </PromptFrame>
  );
}

const ROW =
  "flex w-full min-h-11 items-start gap-3 rounded-md px-3 py-2.5 text-left transition-[background-color,transform] duration-[140ms] ease-out active:scale-[.99] focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50 coarse:min-h-12";
const ROW_OFF = "bg-well hover:bg-wash";
const ROW_ON = "bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink";

/** The mark before a choice: a ring for one-of, a rounded square for any-of, filled with the splash when picked. */
function Mark({ on, multi }: { on: boolean; multi: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`mt-0.5 inline-flex size-5 shrink-0 items-center justify-center ${multi ? "rounded-[6px]" : "rounded-full"} ${on ? "bg-splash text-sheet" : "bg-[color-mix(in_oklab,var(--color-ink)_12%,transparent)]"}`}
    >
      {on ? (
        multi ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="size-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
          >
            <path d="M3.5 8.5l3 3 6-7" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <span className="size-2 rounded-full bg-sheet" />
        )
      ) : null}
    </span>
  );
}

/**
 * One question: its text, its choices as rows that are easy to scan and tap (a number to press, the label, a line
 * on what it means), and "Other" with a text field when the harness takes free text. Arrow keys move between the
 * rows, number keys pick, Space toggles.
 */
function QuestionField({
  question: q,
  number,
  draft,
  onChange,
  onSubmit,
  disabled,
}: {
  question: Question;
  number: number | undefined;
  draft: Draft;
  onChange: (next: Partial<Draft>) => void;
  onSubmit: () => void;
  disabled: boolean;
}) {
  const choices = q.choices ?? [];
  const multi = q.multiSelect === true;
  const labelId = useId();
  const list = useRef<HTMLDivElement>(null);
  const otherRef = useRef<HTMLInputElement>(null);
  const hasOther = q.allowFreeText && choices.length > 0;
  // A row is a checkbox in an any-of list and a radio in a one-of list.
  const mark = (on: boolean) =>
    multi
      ? { role: "checkbox" as const, "aria-checked": on }
      : { role: "radio" as const, "aria-checked": on };

  const pick = (choice: string) => {
    if (multi) {
      const on = draft.picked.includes(choice);
      onChange({ picked: on ? draft.picked.filter((c) => c !== choice) : [...draft.picked, choice] });
    } else onChange({ picked: [choice], otherOn: false });
  };
  const pickOther = () => {
    onChange(multi ? { otherOn: !draft.otherOn } : { otherOn: true, picked: [] });
    requestAnimationFrame(() => otherRef.current?.focus());
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("input, textarea")) return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>("[data-choice]") ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = rows[(at + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
      next?.focus();
      // A one-of list follows focus, as radios do.
      if (!multi && next) next.click();
      return;
    }
    const n = Number.parseInt(e.key, 10);
    if (!e.metaKey && !e.ctrlKey && !e.altKey && n >= 1 && n <= rows.length) {
      e.preventDefault();
      rows[n - 1]?.focus();
      rows[n - 1]?.click();
    }
  };

  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      {number !== undefined || q.header ? (
        <span className="flex items-center gap-2 text-micro font-semibold text-ink-subtle">
          {number !== undefined ? <span className="font-mono tabular-nums">{number}</span> : null}
          {q.header ? <span className="min-w-0 truncate">{q.header}</span> : null}
        </span>
      ) : null}
      {number !== undefined ? (
        <legend id={labelId} className="contents">
          <span className="block text-body font-medium [overflow-wrap:anywhere]">{q.text}</span>
        </legend>
      ) : (
        <legend id={labelId} className="sr-only">
          {q.text}
        </legend>
      )}
      {choices.length ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: a radiogroup or group; its keys are shortcuts for its rows.
        <div
          ref={list}
          {...{ role: multi ? "group" : "radiogroup", "aria-labelledby": labelId }}
          onKeyDown={onKeyDown}
          className="flex flex-col gap-1.5"
        >
          {choices.map((c, i) => {
            const on = draft.picked.includes(c);
            const description = q.choiceDescriptions?.[i];
            return (
              <button
                key={c}
                type="button"
                data-choice
                {...mark(on)}
                tabIndex={multi || on || (draft.picked.length === 0 && !draft.otherOn && i === 0) ? 0 : -1}
                onClick={() => pick(c)}
                className={`${ROW} ${on ? ROW_ON : ROW_OFF}`}
              >
                <Mark on={on} multi={multi} />
                <span className="min-w-0 flex-1">
                  <span className={`block text-ui font-medium ${on ? "" : "text-ink"}`}>{c}</span>
                  {description ? (
                    <span className="mt-0.5 block text-ui text-ink-muted [overflow-wrap:anywhere]">
                      {description}
                    </span>
                  ) : null}
                </span>
                {i < 9 ? (
                  <span
                    aria-hidden="true"
                    className="mt-0.5 hidden size-5 shrink-0 items-center justify-center rounded-[6px] bg-sheet font-mono text-micro text-ink-subtle [@media(pointer:fine)]:inline-flex"
                  >
                    {i + 1}
                  </span>
                ) : null}
              </button>
            );
          })}
          {hasOther ? (
            <div
              className={`flex min-h-11 w-full items-center gap-3 rounded-md px-3 py-1.5 transition-[background-color] duration-[140ms] ease-out coarse:min-h-12 ${draft.otherOn ? ROW_ON : ROW_OFF}`}
            >
              <button
                type="button"
                data-choice
                {...mark(draft.otherOn)}
                aria-label="Other"
                tabIndex={multi || draft.otherOn ? 0 : -1}
                onClick={pickOther}
                className="inline-flex shrink-0 items-center gap-3 rounded-sm focus-visible:outline-2 focus-visible:outline-primary"
              >
                <Mark on={draft.otherOn} multi={multi} />
                <span className="text-ui font-medium">Other</span>
              </button>
              <input
                ref={otherRef}
                aria-label={`Other answer to: ${q.text}`}
                value={draft.other}
                placeholder="Type your own answer"
                autoComplete="off"
                onFocus={() => {
                  if (!draft.otherOn) onChange(multi ? { otherOn: true } : { otherOn: true, picked: [] });
                }}
                onChange={(e) =>
                  onChange({ other: e.target.value, otherOn: true, ...(multi ? {} : { picked: [] }) })
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    onSubmit();
                  }
                }}
                className="h-9 min-w-0 flex-1 bg-transparent text-ui text-ink placeholder:text-ink-subtle focus:outline-none"
              />
            </div>
          ) : null}
        </div>
      ) : (
        <textarea
          aria-labelledby={labelId}
          value={draft.other}
          onChange={(e) => onChange({ other: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSubmit();
            }
          }}
          rows={2}
          placeholder="Your answer"
          className={`${field} h-auto min-h-20 resize-y py-2 leading-relaxed`}
        />
      )}
    </fieldset>
  );
}

/** An MCP server's form or page to open (job-events.md section 2, "People in the loop"). */
function ElicitationPrompt({
  item,
  responder,
  onDone,
  ...frame
}: PromptProps & { item: Elicitation; responder: Responder }) {
  const state = useElicitationAnswer(item, responder, onDone);
  return (
    <PromptFrame
      {...frame}
      title={state.heading}
      error={state.error}
      actions={
        <ElicitationActions item={item} state={state} className={ACTIONS} primaryClassName={PRIMARY_LAST} />
      }
    >
      <ElicitationBody item={item} state={state} well="bg-well" />
    </PromptFrame>
  );
}

function RequestPrompt(props: PromptProps & { item: Request; host: RequestHost }) {
  const r = props.item.request;
  if (r.kind === "job_cleanup") return <CleanupPrompt {...props} cleanup={r} />;
  if (r.kind === "director_confirm") return <DirectorPrompt {...props} confirm={r} />;
  return <DecisionPrompt {...props} />;
}

/**
 * What a job left open when its turn ended (terminal.md, "When the job is done"): every item checked to close, with
 * Keep open and Close all. It never blocks the job: the person can reply instead, and a new turn withdraws it.
 */
function CleanupPrompt({
  item,
  cleanup,
  host,
  onDone,
  ...frame
}: PromptProps & { item: Request; cleanup: CleanupRequest; host: RequestHost }) {
  const [closing, setClosing] = useState<Set<string>>(() => new Set(cleanup.items.map((i) => i.id)));
  const [pending, setPending] = useState<"keep" | "close" | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const all = closing.size === cleanup.items.length;
  const run = async (which: "keep" | "close") => {
    setPending(which);
    setError(null);
    try {
      await host.cleanup({ requestId: item.requestId, close: which === "keep" ? [] : [...closing] });
      onDone();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(null);
    }
  };
  return (
    <PromptFrame
      {...frame}
      title={cleanupTitle(cleanup)}
      error={error}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          keepRef.current?.focus();
        }
      }}
      actions={
        <div className={ACTIONS}>
          <Button
            ref={keepRef}
            variant="neutral"
            disabled={pending !== null}
            onClick={() => void run("keep")}
          >
            Keep open
          </Button>
          <Button
            variant="primary"
            disabled={pending !== null || closing.size === 0}
            onClick={() => void run("close")}
          >
            {pending === "close" ? "Closing" : all ? "Close all" : `Close ${closing.size}`}
          </Button>
        </div>
      }
    >
      <CleanupItems cleanup={cleanup} closing={closing} onChange={setClosing} disabled={pending !== null} />
    </PromptFrame>
  );
}

/** Director's call waiting for its person: Allow runs what was recorded, Deny tells Director; a note goes with either. */
function DirectorPrompt({
  item,
  confirm,
  host,
  onDone,
  ...frame
}: PromptProps & { item: Request; confirm: DirectorRequest; host: RequestHost }) {
  const [pending, setPending] = useState<"yes" | "no" | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<Error | null>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const run = async (which: "yes" | "no") => {
    setPending(which);
    setError(null);
    try {
      const text = note.trim();
      await host.directorConfirm({
        requestId: item.requestId,
        allow: which === "yes",
        ...(text ? { note: text } : {}),
      });
      onDone();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(null);
    }
  };
  return (
    <PromptFrame
      {...frame}
      title={directorQuestion(confirm)}
      error={error}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          denyRef.current?.focus();
        }
      }}
      actions={
        <div className={ACTIONS}>
          <Button ref={denyRef} variant="neutral" disabled={pending !== null} onClick={() => void run("no")}>
            Deny
          </Button>
          <Button variant="primary" disabled={pending !== null} onClick={() => void run("yes")}>
            {directorAllow(confirm)}
          </Button>
        </div>
      }
    >
      <DirectorAsks confirm={confirm} />
      <input
        aria-label="Note for Director"
        placeholder="Add a note (optional)"
        className={field}
        value={note}
        disabled={pending !== null}
        onChange={(e) => setNote(e.target.value)}
      />
    </PromptFrame>
  );
}

function DecisionPrompt({
  item,
  host,
  onDone,
  ...frame
}: PromptProps & { item: Request; host: RequestHost }) {
  const [pending, setPending] = useState<"yes" | "no" | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const declineRef = useRef<HTMLButtonElement>(null);
  const r = item.request;
  const run = async (which: "yes" | "no") => {
    setPending(which);
    setError(null);
    try {
      if (r.kind === "app_install") {
        if (which === "yes") await host.approveApp({ appId: r.appId, manifestHash: r.manifestHash });
        else await host.dismissApp({ requestId: item.requestId });
      } else if (r.kind === "automation_consent")
        await host.consent({ automationId: r.automationId, grant: which === "yes" });
      onDone();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setPending(null);
    }
  };
  if (r.kind === "worker_need" || r.kind === "job_cleanup" || r.kind === "director_confirm") return null;
  const app = r.kind === "app_install";
  return (
    <PromptFrame
      {...frame}
      title={
        app ? (
          <span className="flex items-center gap-3">
            <AppIcon
              name={r.name}
              iconUrl={r.iconUrl}
              className="size-8 shrink-0 rounded-sm bg-well"
              letterClassName="text-ui font-semibold text-ink"
            />
            <span className="min-w-0">{`${r.updated ? "Update" : "Install"} ${r.name}?`}</span>
          </span>
        ) : (
          `Allow "${r.name}" to run as you?`
        )
      }
      error={error}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          declineRef.current?.focus();
        }
      }}
      actions={
        <div className={ACTIONS}>
          <Button
            ref={declineRef}
            variant="neutral"
            disabled={pending !== null}
            onClick={() => void run("no")}
          >
            {app ? "Not now" : "Decline"}
          </Button>
          <Button variant="primary" disabled={pending !== null} onClick={() => void run("yes")}>
            {app ? (pending === "yes" ? "Installing" : "Approve and install") : "Allow"}
          </Button>
        </div>
      }
    >
      {r.kind === "app_install" ? <AppAsks app={r} /> : <AutomationFacts automation={r} mine />}
    </PromptFrame>
  );
}

/**
 * The reminder above the composer once the person chose to reply instead: what still waits, and the way back to it.
 * It keeps the job's "needs you" state in view without taking the composer's place.
 */
export function RequestStrip({
  prompts,
  harnessLabel,
  onShow,
}: {
  prompts: readonly Prompt[];
  harnessLabel: string;
  onShow: () => void;
}) {
  const first = prompts[0];
  if (!first) return null;
  const KindIcon = kindOf(first).icon;
  return (
    <div className={`${SLOT_COLUMN} pt-2`}>
      <div
        role="status"
        className="flex min-h-11 items-center gap-2 rounded-md bg-[color-mix(in_oklab,var(--color-warning)_11%,var(--color-sheet))] pr-1.5 pl-3 coarse:min-h-12"
      >
        <span
          aria-hidden="true"
          className="inline-flex size-5 shrink-0 items-center justify-center text-warning-ink"
        >
          <KindIcon className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate text-ui text-warning-ink">
          {prompts.length === 1 && first.kind === "request" && first.item.request.kind === "job_cleanup"
            ? `${harnessLabel} left ${cleanupCount(first.item.request.items)} open`
            : `${harnessLabel} is waiting on ${prompts.length > 1 ? `${prompts.length} requests` : `your ${kindOf(first).label.toLowerCase()}`}`}
        </span>
        <Button size="sm" variant="ghost" onClick={onShow}>
          Show
        </Button>
      </div>
    </div>
  );
}
