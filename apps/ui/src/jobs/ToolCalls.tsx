import { ArrowUpRightIcon, ChevronDownIcon } from "@heroicons/react/24/outline";
import { directorToolSummary, readableToolNames, toolGroupSummary, toolPresentation } from "@turnpanel/api";
import { createContext, memo, useContext, useId, useState } from "react";
import { Link, useParams } from "react-router";
import { copyText } from "../design/clipboard";
import { formatBytes } from "../design/format";
import { ReferenceLink } from "../files/location";
import type { SurfaceHost } from "../surfaces";
import { DiffView } from "./DiffView";
import { between, formatDuration } from "./format";
import { AppViewButton } from "./McpApp";
import { jsonOutput, McpResultView, StructuredView } from "./McpResult";
import { ToolGroupLabel, ToolLabel } from "./ToolLabel";
import { CATEGORY_ICON, toolIcon } from "./tool-icons";
import type { CallApproval, ToolCall, ToolCategory, ToolGroup } from "./transcript";

const VERB: Record<ToolCategory, [string, string]> = {
  read: ["Read a file", "Read {n} files"],
  edit: ["Edited a file", "Edited {n} files"],
  delete: ["Deleted a file", "Deleted {n} files"],
  move: ["Moved a file", "Moved {n} files"],
  search: ["Ran a search", "Ran {n} searches"],
  execute: ["Ran a command", "Ran {n} commands"],
  fetch: ["Fetched a page", "Fetched {n} pages"],
  browser: ["Used the browser", "Used the browser {n} times"],
  think: ["Thought it through", "Thought it through {n} times"],
  turnpanel: ["Used a TurnPanel tool", "Used {n} TurnPanel tools"],
  other: ["Used a tool", "Used {n} tools"],
};

export const groupTitle = (category: ToolCategory, n: number) =>
  n === 1 ? VERB[category][0] : VERB[category][1].replace("{n}", String(n));

const joinNaturally = (items: string[]): string =>
  items.length <= 1
    ? (items[0] ?? "")
    : items.length === 2
      ? `${items[0]} and ${items[1]}`
      : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/** A folded step's sentence: each kind of work it did, counted, in the order it first came ("Read 4 files and ran a command"). */
export function stepTitle(calls: readonly ToolCall[], director = false): string {
  if (director) {
    const actions = directorToolSummary(calls);
    if (actions) return actions;
  }
  const summary = toolGroupSummary(calls);
  if (summary) return summary;
  const counts = new Map<ToolCategory, number>();
  for (const c of calls) counts.set(c.category, (counts.get(c.category) ?? 0) + 1);
  const parts = [...counts].map(([category, n], i) => {
    const phrase = director && category === "turnpanel" ? "Workspace activity" : groupTitle(category, n);
    return i === 0 ? phrase : phrase.charAt(0).toLowerCase() + phrase.slice(1);
  });
  return joinNaturally(parts);
}

/**
 * Whether a call of this category starts open. Only edits and writes do, and only while the person's "Show edits
 * and writes expanded" preference is on (Settings > Chat); everything else starts folded.
 */
export const opensByDefault = (category: ToolCategory, expandEdits: boolean): boolean =>
  expandEdits && category === "edit";

const STATUS_WORD: Record<ToolCall["status"], string> = {
  running: "Running",
  ok: "Done",
  error: "Failed",
  cancelled: "Cancelled",
};

/**
 * How a call's approval stands, said on its row (ticket #80): "Waiting for you" until someone answers, then the
 * answer and who gave it. `viewer` is the person looking, so their own answer reads "by you".
 */
export function approvalWords(approval: CallApproval, viewer?: string): { short: string; full: string } {
  const r = approval.resolved;
  if (!r)
    return approval.forPerson && approval.forPerson.id !== viewer
      ? { short: "Waiting for a teammate", full: "Waiting for a teammate's answer" }
      : { short: "Waiting for you", full: "Waiting for your answer" };
  if (r.by === "timeout") return { short: "Timed out", full: "Not answered in time" };
  if (r.by === "cancelled") return { short: "Not answered", full: "Not answered: the turn was stopped" };
  if (r.director) {
    const short =
      r.option?.kind === "reject_once" || r.option?.kind === "reject_always" ? "Rejected" : "Allowed";
    return { short: `${short} by Director`, full: `${short} by Director: ${r.director.reason}` };
  }
  if (r.auto) return { short: "Auto-allowed", full: "Auto-allowed by the job's permission mode" };
  const kind = r.option?.kind;
  const short =
    kind === "allow_once"
      ? "Allowed once"
      : kind === "allow_always"
        ? "Always allowed"
        : kind === "reject_once" || kind === "reject_always"
          ? "Rejected"
          : "Answered";
  const who = viewer && r.by.id === viewer ? "by you" : "by a teammate";
  return { short, full: `${short} ${who}` };
}

/** A timeline step's 20px glyph tile; its tint names the state (design.md, agent timeline). */
/**
 * The column a run's parts stack in. Parts sit 4px apart, but a call row that follows another call row (a call or a
 * group of them) gives that gap back, so a run of calls reads as one compact list. Rows are 24px (32px on touch), so
 * their tiles sit 4px apart (12px on touch); the rows touch, so the whole width of each stays its own target.
 */
export const RUN_COLUMN = "flex flex-col gap-1 [&>[data-call]+[data-call]]:-mt-1";

export const STEP_GLYPH = "inline-flex size-5 shrink-0 items-center justify-center rounded-sm";
export const STEP_TONE = {
  done: "bg-accent/20 text-accent-deep",
  running: "bg-splash/10 text-splash-ink",
  reasoning: "bg-indigo/15 text-indigo",
  failed: "bg-error/15 text-error-ink",
  neutral: "bg-well text-ink-muted",
} as const;

/** The disclosure caret: hidden until the row is hovered or focused (always there on touch), turned when open. */
export function Caret({ open, group }: { open: boolean; group: string }) {
  return (
    <ChevronDownIcon
      aria-hidden="true"
      className={`size-3.5 shrink-0 transition-[transform,opacity] duration-200 ${
        open ? "rotate-180" : `opacity-0 ${group} [@media(hover:none)]:opacity-100`
      }`}
    />
  );
}

/** A tile with the icon of a kind of work, for the rows that stand for a stretch of calls (a folded step). */
export function CategoryGlyph({ category, tone }: { category: ToolCategory; tone: keyof typeof STEP_TONE }) {
  const Svg = CATEGORY_ICON[category] ?? CATEGORY_ICON.other;
  return (
    <span aria-hidden="true" className={`${STEP_GLYPH} ${STEP_TONE[tone]}`}>
      <Svg className="size-3.5" />
    </span>
  );
}

function Glyph({
  category,
  status,
  name,
  iconUrl,
}: {
  category: ToolCategory;
  status: ToolCall["status"] | "group";
  /** The tool's own name, which picks a closer icon than its category does. */
  name?: string;
  iconUrl?: string | undefined;
}) {
  const Svg =
    name === undefined ? (CATEGORY_ICON[category] ?? CATEGORY_ICON.other) : toolIcon({ name, category });
  const tone =
    status === "error"
      ? STEP_TONE.failed
      : status === "running"
        ? STEP_TONE.running
        : category === "think"
          ? STEP_TONE.reasoning
          : status === "cancelled"
            ? STEP_TONE.neutral
            : STEP_TONE.done;
  return (
    <span
      aria-hidden="true"
      className={`${STEP_GLYPH} ${tone} ${status === "running" ? "working-ring" : ""}`}
    >
      {iconUrl ? <img src={iconUrl} alt="" className="size-3.5 rounded-sm" /> : <Svg className="size-3.5" />}
    </span>
  );
}

function pretty(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return String(value);
  }
}

/** The argument that says what a call is about, shown as a quiet mono pill when the row opens. */
function headline(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  const out: string[] = [];
  for (const key of ["command", "cmd", "path", "file_path", "url", "query", "pattern"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim()) out.push(v.length > 400 ? `${v.slice(0, 399)}...` : v);
  }
  return out.slice(0, 2);
}

const PRE =
  "max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-well p-3 font-mono text-micro text-ink-muted [overflow-wrap:anywhere]";

/** A running call's progress as its server reported it: its message, a share done, or both. */
export function progressWords(progress: ToolCall["progress"]): string | undefined {
  if (!progress) return undefined;
  const share =
    progress.progress !== undefined && progress.total
      ? `${Math.round(Math.min(1, progress.progress / progress.total) * 100)}%`
      : progress.progress !== undefined
        ? String(progress.progress)
        : undefined;
  return [progress.message, share].filter(Boolean).join(" ") || undefined;
}

/**
 * One tool call as a quiet timeline line, as v1 drew it: a tinted glyph tile, the title, then mono readouts
 * (summary, how long it took) and a caret that shows on hover. It opens with no box to its input, the output it
 * streamed, the preview of large output and file diffs.
 */
export const ToolRow = memo(function ToolRow({
  call,
  nested = false,
  director = false,
  child,
  expandEdits = false,
  viewer,
  pathHost,
}: {
  call: ToolCall;
  nested?: boolean;
  director?: boolean | undefined;
  /** The person looking, so an approval they gave reads "by you". */
  viewer?: string | undefined;
  pathHost?: SurfaceHost | undefined;
  /** Where the job of the harness's sub-agent this call ran opens (jobs.md section 3, "Built-in sub-agents"). */
  child?: { href: string; open: () => void } | undefined;
  /** The person's preference: an edit or write starts open, so its diff is in view (Settings > Chat). */
  expandEdits?: boolean;
}) {
  // The preference only sets where a call starts; once the person opens or closes it, their choice stands.
  const [chosen, setChosen] = useState<boolean | null>(null);
  const id = useId();
  const presentation = toolPresentation(call);
  const { spaceId } = useParams();
  const fields = call.input && typeof call.input === "object" ? (call.input as Record<string, unknown>) : {};
  const paths = [
    ...new Set([...call.locations.map((location) => location.path), fields.path, fields.file_path]),
  ].filter((path): path is string => typeof path === "string" && /^(?:\/[^/]|[A-Za-z]:[\\/])/.test(path));
  const pills = headline(call.input).filter((pill) => !pathHost?.pathLink || !paths.includes(pill));
  const hasDetail =
    Boolean(call.name) ||
    paths.length > 0 ||
    call.output.length > 0 ||
    pills.length > 0 ||
    call.input !== undefined ||
    Boolean(call.outputRef) ||
    Boolean(call.diff?.length) ||
    Boolean(call.result) ||
    Boolean(call.approval?.resolved?.feedback);
  const open = hasDetail && (chosen ?? opensByDefault(call.category, expandEdits));
  const took = between(call.startedAt, call.endedAt);
  const running = call.status === "running";
  // A TurnPanel or MCP tool's JSON answer reads better as fields than as JSON (the raw form is a click away).
  const showStructured =
    open && !call.result && !running && (call.category === "turnpanel" || call.name.startsWith("mcp__"));
  const terminal = spaceId && presentation.id.startsWith("terminal.");
  // Closed rows only need output for a terminal link whose session isn't already in the input.
  const parsed =
    showStructured || (terminal && fields.sessionId == null) ? jsonOutput(call.output) : undefined;
  const structured = showStructured ? parsed : undefined;
  const terminalId = fields.sessionId ?? (parsed as { sessionId?: unknown } | undefined)?.sessionId;
  const terminalLink =
    terminal && typeof terminalId === "string"
      ? `/spaces/${spaceId}/terminal?session=${encodeURIComponent(terminalId)}`
      : null;
  const progress = running ? progressWords(call.progress) : undefined;
  const approval = call.approval ? approvalWords(call.approval, viewer) : undefined;
  const waiting = call.approval !== undefined && !call.approval.resolved;
  const refused =
    call.approval?.resolved?.option?.kind === "reject_once" ||
    call.approval?.resolved?.option?.kind === "reject_always";
  const feedback = call.approval?.resolved?.feedback;
  const summary = call.summary && readableToolNames(call.summary);
  const readout = Boolean(progress || summary || call.locations[0]?.path);
  return (
    <div data-call="" className="group text-ui">
      <div className={child || terminalLink ? "flex items-center gap-1" : "contents"}>
        <button
          type="button"
          data-tool-label=""
          aria-expanded={open}
          aria-controls={id}
          disabled={!hasDetail}
          onClick={() => setChosen(!open)}
          className={`group/tool-step flex min-h-6 items-center gap-2 rounded-sm px-2 text-left transition-colors duration-100 hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary disabled:hover:bg-transparent coarse:min-h-8 ${child || terminalLink ? "-ml-2 min-w-0 flex-1" : "-mx-2 w-[calc(100%+1rem)]"} ${nested ? "" : ""}`}
        >
          <Glyph
            category={call.category}
            status={call.status}
            name={presentation.id}
            iconUrl={presentation.iconUrl}
          />
          <span
            title={`${presentation.toolName}\n${pretty(call.input)}`}
            className={`min-w-0 ${presentation.source === "turnpanel" ? "break-words" : "truncate"} transition-colors duration-100 ${
              running ? "font-medium text-ink" : "text-ink-muted group-hover:text-ink"
            }`}
          >
            <ToolLabel
              presentation={
                director && presentation.source === "turnpanel" && !running
                  ? { ...presentation, sentence: presentation.phrase }
                  : presentation
              }
            />
          </span>
          {presentation.meta && presentation.source !== "turnpanel" ? (
            <span className="min-w-0 truncate text-micro text-ink-subtle" title={presentation.meta}>
              · {presentation.meta}
            </span>
          ) : null}
          {/* The progress and summary shrink with the title, so a long one (an error's JSON, a deep path)
              truncates instead of pushing the time and caret past the row and the page sideways. */}
          {readout ? (
            <span className="ml-auto flex min-w-0 items-center gap-2 font-mono text-micro text-ink-subtle tabular-nums">
              {progress ? (
                <span className="min-w-0 truncate" title={progress} data-progress>
                  {progress}
                </span>
              ) : null}
              {summary || call.locations[0]?.path ? (
                <span className="min-w-0 truncate" title={summary ?? call.locations[0]?.path}>
                  {summary ?? call.locations[0]?.path}
                </span>
              ) : null}
            </span>
          ) : null}
          {/* Only what can't shrink: the approval word, the status, the time and the caret. */}
          <span
            className={`flex shrink-0 items-center gap-2 font-mono text-micro text-ink-subtle tabular-nums ${readout ? "" : "ml-auto"}`}
          >
            {approval ? (
              <span
                title={approval.full}
                data-approval={waiting ? "waiting" : "answered"}
                className={`shrink-0 font-sans ${
                  waiting
                    ? "rounded-full bg-warning/15 px-2 py-0.5 font-semibold text-warning-ink"
                    : refused
                      ? "text-ink-muted"
                      : ""
                }`}
              >
                <span aria-hidden="true">{waiting ? approval.short : approval.full}</span>
                <span className="sr-only">{approval.full}</span>
              </span>
            ) : null}
            {call.name === "agent.activity" ||
            call.status === "error" ||
            (call.status === "cancelled" && !refused) ? (
              <span className={`shrink-0 ${call.status === "error" ? "text-error-ink" : ""}`}>
                {call.name === "agent.activity" && call.summary === "Paused on usage limit"
                  ? "Paused"
                  : STATUS_WORD[call.status]}
              </span>
            ) : null}
            {took !== null && !running ? <span className="shrink-0">{formatDuration(took)}</span> : null}
            {hasDetail ? (
              <Caret
                open={open}
                group="group-hover/tool-step:opacity-100 group-focus-visible/tool-step:opacity-100"
              />
            ) : null}
          </span>
        </button>
        {terminalLink ? (
          <Link
            to={terminalLink}
            className="-mr-2 inline-flex min-h-6 shrink-0 items-center gap-1 rounded-sm px-2 text-micro font-semibold text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-8"
          >
            Open terminal
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
          </Link>
        ) : null}
        {child ? (
          <a
            href={child.href}
            aria-label={`Open the sub-agent's job: ${presentation.sentence}`}
            onClick={(e) => {
              // A plain click stays in the app; a modified one opens a tab as any link does.
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              child.open();
            }}
            className="-mr-2 inline-flex min-h-6 shrink-0 items-center gap-1 rounded-sm px-2 text-micro font-semibold text-ink-muted transition-colors duration-100 hover:bg-wash hover:text-ink focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-8"
          >
            Open
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
          </a>
        ) : null}
      </div>
      {open ? (
        <div id={id} className="flex flex-col gap-2 pt-1 pb-2 sm:ml-7">
          <div className="flex min-w-0 max-w-full flex-col items-start gap-2">
            <span className="break-words text-micro text-ink-subtle">{presentation.toolName}</span>
            <button
              type="button"
              className="shrink-0 rounded-sm px-2 py-1 text-micro text-ink-muted hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary"
              onClick={() =>
                void copyText(
                  [presentation.text, pretty(call.input), call.output].filter(Boolean).join("\n\n"),
                  "Step",
                )
              }
            >
              Copy step
            </button>
          </div>
          {pathHost?.pathLink && paths.length > 0 ? (
            <div className="flex flex-wrap gap-2 font-mono text-micro [overflow-wrap:anywhere]">
              {paths.map((path) => (
                <ReferenceLink key={path} path={path} host={pathHost}>
                  {path}
                </ReferenceLink>
              ))}
            </div>
          ) : null}
          {pills.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {pills.map((p) => (
                <span
                  key={p}
                  className="max-w-full break-words rounded-full bg-well px-2 py-0.5 font-mono text-micro text-ink-muted [overflow-wrap:anywhere]"
                >
                  {p}
                </span>
              ))}
            </div>
          ) : null}
          {call.input !== undefined && call.input !== null ? (
            <pre className={PRE}>{pretty(call.input)}</pre>
          ) : null}
          {call.result ? (
            <McpResultView result={call.result} />
          ) : structured !== undefined ? (
            <StructuredView value={structured} />
          ) : call.output ? (
            <pre className={PRE}>{call.output}</pre>
          ) : null}
          <AppViewButton call={call} />
          {call.outputRef ? (
            <div className="flex flex-col gap-1">
              <pre className={PRE}>{call.outputRef.truncatedPreview}</pre>
              <p className="text-micro text-ink-subtle">
                Showing the start of {formatBytes(call.outputRef.bytes)} of output.
              </p>
            </div>
          ) : null}
          {call.diff?.map((d) => (
            <DiffView key={d.path} diff={d} />
          ))}
          {call.trimmed?.length ? <LoadWhole seqs={call.trimmed} /> : null}
          {feedback ? (
            <p className="text-micro text-ink-subtle [overflow-wrap:anywhere]">
              {approval?.full}, saying "{feedback}"
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/**
 * Loads a call's shortened events whole (job-events.md section 4, "Reading a thread"); the transcript provides it
 * where the thread can be read again.
 */
export const LoadWholeContext = createContext<((seqs: readonly number[]) => Promise<void>) | null>(null);

/** Under a call whose output, input or diff the first load shortened: one click shows all of it. */
function LoadWhole({ seqs }: { seqs: readonly number[] }) {
  const load = useContext(LoadWholeContext);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  if (!load) return null;
  return (
    <p className="flex items-center gap-2 text-micro text-ink-subtle">
      <span>{state === "failed" ? "The rest couldn't be loaded." : "Shortened to load faster."}</span>
      <button
        type="button"
        disabled={state === "loading"}
        onClick={() => {
          setState("loading");
          load(seqs).then(
            () => setState("idle"),
            () => setState("failed"),
          );
        }}
        className="rounded-sm font-semibold text-ink-muted underline-offset-2 hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-60"
      >
        {state === "loading" ? "Loading…" : state === "failed" ? "Try again" : "Show all of it"}
      </button>
    </p>
  );
}

/**
 * Several calls of one category in a row: one line ("Read 4 files") with its step count, opening to the calls.
 * It stays open while the agent is still working (`live`) and closes when the turn ends, unless the person chose.
 */
export function ToolGroupRow({
  group,
  director = false,
  live = false,
  expandEdits = false,
  viewer,
  pathHost,
}: {
  group: ToolGroup;
  director?: boolean;
  live?: boolean;
  viewer?: string | undefined;
  pathHost?: SurfaceHost | undefined;
  /** The person's preference: a group of edits and writes starts open, and so does each call in it. */
  expandEdits?: boolean;
}) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? (live || opensByDefault(group.category, expandEdits));
  const id = useId();
  const actions = director
    ? (directorToolSummary(group.calls) ??
      (group.category === "turnpanel" ? "Workspace activity" : undefined))
    : undefined;
  const running = group.calls.some((c) => c.status === "running");
  const failed = group.calls.filter((c) => c.status === "error").length;
  const total = group.calls.reduce((sum, c) => sum + (between(c.startedAt, c.endedAt) ?? 0), 0);
  return (
    <div data-call="" className="text-ui">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setChosen(!open)}
        className="group/trace-group -mx-2 flex min-h-6 w-[calc(100%+1rem)] items-center gap-2 rounded-sm px-2 text-left transition-colors duration-100 hover:bg-wash focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-8"
      >
        <Glyph category={group.category} status={running ? "running" : failed ? "error" : "group"} />
        <span
          className={`min-w-0 [overflow-wrap:anywhere] transition-colors duration-100 ${
            open ? "font-medium text-ink" : "text-ink-muted group-hover/trace-group:text-ink"
          }`}
        >
          {actions ??
            (toolGroupSummary(group.calls) ? (
              <ToolGroupLabel calls={group.calls} />
            ) : (
              groupTitle(group.category, group.calls.length)
            ))}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-micro text-ink-subtle tabular-nums">
          {failed ? <span className="text-error-ink">{failed} failed</span> : null}
          {director ? null : <span>{group.calls.length} steps</span>}
          {total > 0 && !running ? <span>{formatDuration(total)}</span> : null}
          <Caret
            open={open}
            group="group-hover/trace-group:opacity-100 group-focus-visible/trace-group:opacity-100"
          />
        </span>
      </button>
      {open ? (
        <div id={id} className="mt-1 mb-1 ml-2 flex flex-col border-l-2 border-line pl-4">
          {group.calls.map((c) => (
            <ToolRow
              key={c.key}
              call={c}
              nested
              director={director}
              expandEdits={expandEdits}
              viewer={viewer}
              pathHost={pathHost}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
