import { ArrowUpRightIcon, PencilSquareIcon, PlusIcon } from "@heroicons/react/24/outline";
import { directorTools } from "@turnpanel/api";
import { useState } from "react";
import { Link } from "react-router";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { CheckBox } from "../design/controls";
import { Outcome } from "../design/kit";

export const PLAN_PATH = directorTools.DIRECTOR_PLAN_PATH;
const template = "# To do\n\n# Responsibilities\n\n# Scratchpad\n";
type Version = { content: string; etag?: string };
export type Draft = Version & { section?: string; prefix?: string; suffix?: string };

/** Edit one heading without reformatting the rest of the person's Markdown. */
export function sectionDraft(version: Version, section: string): Draft {
  const headings = [...version.content.matchAll(/^# (.+)$/gm)];
  const at = headings.findIndex((m) => m[1]?.trim() === section);
  const heading = headings[at];
  const end = headings[at + 1]?.index ?? version.content.length;
  if (!heading || headings.some((m, i) => i !== at && m[1]?.trim() === section)) return version;
  const start = heading.index + heading[0].length;
  return {
    ...version,
    section,
    prefix: `${version.content.slice(0, start)}\n`,
    content: version.content.slice(start, end).trim(),
    suffix: `\n\n${version.content.slice(end)}`,
  };
}

export type PlanTask = { line: number; done: boolean; text: string; link?: string };

export function planTasks(content: string): PlanTask[] {
  const tasks: PlanTask[] = [];
  let code = false;
  content.split("\n").forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    if (code) return;
    const match = /^\s*[-*] \[([ xX])\]\s+(.+)$/.exec(line);
    if (!match?.[2]) return;
    const link = /\[Job\]\((\/spaces\/[\w-]+\/jobs\/[\w-]+)\)\s*$/.exec(match[2]);
    tasks.push({
      line: i,
      done: match[1] !== " ",
      text: match[2].replace(link?.[0] ?? "", "").trim(),
      ...(link?.[1] ? { link: link[1] } : {}),
    });
  });
  return tasks;
}

function appendTask(content: string, text: string) {
  const lines = content.split("\n");
  const heading = lines.findIndex((l) => /^# To do\s*$/i.test(l));
  if (heading < 0) return `# To do\n- [ ] ${text}\n\n${content}`;
  lines.splice(heading + 1, 0, `- [ ] ${text}`);
  return lines.join("\n");
}

export function usePlan(space: string, enabled: boolean) {
  const file = useTool(
    "files.read",
    { path: PLAN_PATH },
    { space, enabled, staleTime: 10_000, refetchInterval: 15_000, retry: false },
  );
  const version: Version | undefined =
    file.error?.code === "not_found"
      ? { content: template }
      : file.data?.etag && !file.data.more && file.data.encoding === "utf8"
        ? { content: file.data.content, etag: file.data.etag }
        : undefined;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [idea, setIdea] = useState("");
  const write = useToolMutation("files.write", {
    space,
    onSuccess: async () => {
      setDraft(null);
      if (!draft) setIdea("");
      await file.refetch();
    },
    onError: () => {
      void file.refetch();
    },
  });
  function save(value: Draft) {
    write.mutate({
      path: PLAN_PATH,
      content: (value.prefix ?? "") + value.content + (value.suffix ?? ""),
      ...(value.etag ? { ifMatch: value.etag } : { ifAbsent: true }),
    });
  }
  const tasks = planTasks(version?.content ?? "");
  return {
    version,
    draft,
    setDraft,
    idea,
    setIdea,
    write,
    tasks,
    save,
    error: file.error?.code === "not_found" ? null : file.error,
    loading: file.isPending,
    toggle(task: PlanTask) {
      if (!version) return;
      const lines = version.content.split("\n");
      lines[task.line] = lines[task.line]?.replace(/\[[ xX]\]/, task.done ? "[ ]" : "[x]") ?? "";
      save({ ...version, content: lines.join("\n") });
    },
  };
}
export type Plan = ReturnType<typeof usePlan>;

/** Quick task capture bar following design.md input styling (well fill, splash focus ring, no resting border). */
export function QuickTask({ plan, compact = false }: { plan: Plan; compact?: boolean }) {
  const { version, write, idea, setIdea, save, loading } = plan;
  const busy = write.isPending;
  // Reserve the exact 40px height with a skeleton while Plan.md is loading so the Work list never shifts down.
  if (!version) {
    return loading ? (
      <div aria-hidden="true" className="skeleton h-10 w-full shrink-0 rounded-sm coarse:h-11" />
    ) : null;
  }
  if (plan.error) return null;
  return (
    <form
      className="flex h-10 min-w-0 shrink-0 items-center gap-1 rounded-sm bg-well px-2.5 transition-[background-color,box-shadow] duration-[240ms] focus-within:bg-sheet focus-within:shadow-[0_0_0_1px_var(--color-splash),0_0_0_4px_color-mix(in_oklab,var(--color-splash)_28%,transparent)] coarse:h-11"
      onSubmit={(e) => {
        e.preventDefault();
        if (idea.trim() && !busy) save({ ...version, content: appendTask(version.content, idea.trim()) });
      }}
    >
      <PlusIcon aria-hidden="true" className="size-4 shrink-0 text-ink-subtle" />
      <input
        aria-label="New to-do"
        className="h-9 min-w-0 flex-1 bg-transparent px-1.5 text-ui text-ink outline-none placeholder:text-ink-subtle coarse:h-11"
        placeholder={compact ? "Add task…" : "Add a task or idea…"}
        disabled={busy}
        value={idea}
        onChange={(e) => setIdea(e.target.value)}
      />
      <Button size="sm" variant="tonal" type="submit" disabled={!idea.trim() || busy}>
        Add
      </Button>
    </form>
  );
}

/** Inline confirmation strip when delegating a planned task to Director. */
export function DelegatePrompt({
  task,
  tasks,
  jobId,
  space,
  paused,
  onDone,
  onCancel,
}: {
  task: PlanTask;
  tasks: PlanTask[];
  jobId: string;
  space: string;
  paused: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const send = useToolMutation("jobs.send", { space, onSuccess: onDone });
  const stillValid = tasks.some((t) => t.text === task.text && !t.done && !t.link);
  return (
    <div className="flex flex-col gap-2 rounded-md bg-well p-3.5 text-ui">
      <p className="break-words text-ink">Ask Director to organize and start “{task.text}”?</p>
      {send.error ? <Outcome error={send.error} /> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="primary"
          disabled={paused || send.isPending || !stillValid}
          onClick={() =>
            send.mutate({
              jobId,
              message: {
                text: `Please take on this planned task from ${PLAN_PATH}: ${JSON.stringify(task.text)}. Check for existing work first, confirm unclear scope, then delegate in the right space. Link the job on the matching task and verify the outcome before checking it off.`,
              },
            })
          }
        >
          Send to Director
        </Button>
        <Button size="sm" variant="neutral" disabled={send.isPending} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Clean Radix-based task row used in the Work List view. */
export function TaskRow({
  task,
  busy,
  paused,
  onToggle,
  onDelegate,
}: {
  task: PlanTask;
  busy: boolean;
  paused: boolean;
  onToggle: () => void;
  onDelegate: () => void;
}) {
  return (
    <li className="group flex min-h-10 items-center gap-3 rounded-sm px-2.5 py-1.5 hover:bg-wash coarse:min-h-12">
      <CheckBox
        label={task.text}
        checked={task.done}
        disabled={busy}
        onCheckedChange={() => !busy && onToggle()}
      />
      <span
        className={`min-w-0 flex-1 text-ui [overflow-wrap:anywhere] ${
          task.done ? "text-ink-subtle line-through" : "text-ink"
        }`}
      >
        {task.text}
      </span>
      {task.link ? (
        <Link className="link shrink-0 text-micro" to={task.link}>
          Open job
        </Link>
      ) : !task.done ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={paused}
          onClick={onDelegate}
          className="shrink-0 opacity-80 group-hover:opacity-100"
        >
          Delegate
          <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
        </Button>
      ) : null}
    </li>
  );
}

/** Markdown editor for either the whole Plan.md or a single section (Responsibilities / Scratchpad). */
export function PlanMarkdownEditor({ plan }: { plan: Plan }) {
  const { draft, setDraft, version, write, save } = plan;
  if (!draft || !version) return null;
  const busy = write.isPending;
  const conflicted = draft.etag !== version.etag;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 rounded-md bg-well p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display text-body font-semibold text-ink">{draft.section ?? "Edit plan"}</h3>
        <span className="font-mono text-micro text-ink-subtle">{PLAN_PATH}</span>
      </div>
      <p className="text-micro text-ink-muted">
        {draft.section === "Responsibilities"
          ? "Describe the scope, permitted actions, triggers and escalation rules. Saving does not grant access or start a schedule."
          : draft.section === "Scratchpad"
            ? "Keep temporary ideas and working notes here."
            : "Use - [ ] for tasks. Keep ideas and standing responsibilities under their headings."}
      </p>
      {write.error ? <Outcome error={write.error} /> : null}
      <textarea
        className={`${field} !bg-sheet min-h-56 flex-1 font-mono text-micro leading-relaxed`}
        aria-label={draft.section ?? "Plan Markdown"}
        disabled={busy}
        value={draft.content}
        onChange={(e) => setDraft({ ...draft, content: e.target.value })}
      />
      {conflicted ? (
        <div role="alert" className="rounded-sm bg-sheet p-3 text-ui text-warning-ink">
          This plan changed elsewhere. Copy your edits, cancel and merge them with the new version.
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-micro text-ink-muted">
            {version.content}
          </pre>
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button size="sm" variant="primary" disabled={busy || conflicted} onClick={() => save(draft)}>
          Save plan
        </Button>
        <Button
          size="sm"
          variant="neutral"
          disabled={busy}
          onClick={() => {
            write.reset();
            setDraft(null);
          }}
        >
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Dedicated Responsibilities & Scratchpad cards for the Work hub. */
export function ResponsibilitiesView({
  plan,
  jobId,
  space,
  paused,
  onSent,
}: {
  plan: Plan;
  jobId: string;
  space: string;
  paused: boolean;
  onSent?: (() => void) | undefined;
}) {
  const { version, write, setDraft, tasks } = plan;
  const send = useToolMutation("jobs.send", { space, onSuccess: onSent });
  const busy = write.isPending;

  if (!version) {
    return (
      <p className="rounded-md bg-well p-4 text-ui text-ink-muted">
        {plan.loading
          ? "Loading plan…"
          : "Open the plan in Files. Only complete UTF-8 files can be edited here."}
      </p>
    );
  }

  const taskLines = new Set(tasks.map((t) => t.line));
  const sections = version.content
    .split("\n")
    .filter((line, i) => !taskLines.has(i) && !/^# To do\s*$/i.test(line))
    .join("\n")
    .split(/^# /m)
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <div className="flex flex-col gap-4">
      {send.error ? <Outcome error={send.error} /> : null}
      {send.isSuccess ? (
        <p role="status" className="text-ui text-accent-deep">
          Requested a read-only review from Director. Follow the reply in chat.
        </p>
      ) : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {sections.map((section) => {
          const [heading, ...body] = section.split("\n");
          const text = body.join("\n").trim();
          const editable = heading === "Scratchpad" || heading === "Responsibilities";
          return (
            <section key={section} className="flex flex-col gap-3 rounded-md bg-well p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-display text-h3 font-semibold text-ink">{heading}</h3>
                {editable ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Edit ${heading}`}
                    disabled={busy}
                    onClick={() => {
                      write.reset();
                      setDraft(sectionDraft(version, heading));
                    }}
                  >
                    <PencilSquareIcon aria-hidden="true" className="size-4" />
                    Edit
                  </Button>
                ) : null}
              </div>
              <p className="min-h-16 whitespace-pre-wrap break-words text-ui leading-relaxed text-ink-muted">
                {text ||
                  (heading === "Scratchpad"
                    ? "Keep working notes, loose ideas and rough context here."
                    : heading === "Responsibilities"
                      ? "No standing responsibilities recorded yet. Add what Director should monitor over time."
                      : "")}
              </p>
              {heading === "Responsibilities" && text ? (
                <div className="mt-auto pt-1">
                  <Button
                    size="sm"
                    variant="tonal"
                    disabled={paused || send.isPending || busy}
                    onClick={() =>
                      send.mutate({
                        jobId,
                        message: {
                          text: `Review the Responsibilities section in ${PLAN_PATH} against current resources and existing automations. Report gaps and suggest a maintenance plan with review dates. Read only. Ask me before making changes or scheduling anything.`,
                        },
                      })
                    }
                  >
                    Review with Director
                  </Button>
                </div>
              ) : null}
            </section>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-micro text-ink-subtle">
        <span className="font-mono break-all">{PLAN_PATH}</span>
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            write.reset();
            setDraft(version);
          }}
        >
          <PencilSquareIcon aria-hidden="true" className="size-4" />
          Edit full Markdown
        </Button>
      </div>
    </div>
  );
}
