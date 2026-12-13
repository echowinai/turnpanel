import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  DocumentTextIcon,
  PencilSquareIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { directorTools } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { Outcome } from "../design/kit";

const path = directorTools.DIRECTOR_PLAN_PATH;
const template = "# To do\n\n# Responsibilities\n\n# Scratchpad\n";
type Version = { content: string; etag?: string };
type Draft = Version & { section?: string; prefix?: string; suffix?: string };

/** Edit one heading without reformatting the rest of the person's Markdown. */
function sectionDraft(version: Version, section: string): Draft {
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
type Task = { line: number; done: boolean; text: string; link?: string };

export function planTasks(content: string) {
  const tasks: Task[] = [];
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
    { path },
    { space, enabled, refetchInterval: 15000, retry: false, staleTime: 0 },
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
      path,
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
    toggle(task: Task) {
      if (!version) return;
      const lines = version.content.split("\n");
      lines[task.line] = lines[task.line]?.replace(/\[[ xX]\]/, task.done ? "[ ]" : "[x]") ?? "";
      save({ ...version, content: lines.join("\n") });
    },
  };
}
export type Plan = ReturnType<typeof usePlan>;

export function QuickTask({ plan, compact = false }: { plan: Plan; compact?: boolean }) {
  const { version, write, idea, setIdea, save } = plan;
  const busy = write.isPending;
  if (!version || plan.error) return null;
  return (
    <form
      className="flex min-w-0 flex-1 items-center rounded-sm border border-line bg-sheet px-2 focus-within:border-splash"
      onSubmit={(e) => {
        e.preventDefault();
        if (idea.trim() && !busy) save({ ...version, content: appendTask(version.content, idea.trim()) });
      }}
    >
      <PlusIcon aria-hidden="true" className="size-4 text-ink-subtle" />
      <input
        aria-label="New to-do"
        className="h-9 min-w-0 flex-1 bg-transparent px-2 text-ui outline-none placeholder:text-ink-subtle"
        placeholder={compact ? "Task…" : "Add a task or idea…"}
        disabled={busy}
        value={idea}
        onChange={(e) => setIdea(e.target.value)}
      />
      <button
        className="rounded-sm px-2 py-1 text-micro font-semibold text-splash-ink hover:bg-wash disabled:text-ink-subtle"
        type="submit"
        disabled={!idea.trim() || busy}
      >
        Add
      </button>
    </form>
  );
}

export function PlanPanel({
  plan,
  live,
  history,
  jobId,
  space,
  paused,
}: {
  plan: Plan;
  live: ReactNode;
  history: ReactNode;
  jobId: string;
  space: string;
  paused: boolean;
}) {
  const { draft, setDraft, version, write, save, tasks } = plan;
  const [dispatch, setDispatch] = useState<Task | null>(null);
  const send = useToolMutation("jobs.send", { space, onSuccess: () => setDispatch(null) });
  const busy = write.isPending;
  const taskLines = new Set(tasks.map((t) => t.line));
  const done = tasks.filter((t) => t.done).length;
  if (!version || plan.error)
    return (
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {live}
        {plan.error ? (
          <Outcome error={plan.error} />
        ) : (
          <p className="p-2 text-micro text-ink-muted">
            {plan.loading
              ? "Loading plan…"
              : "Open the plan in Files. Only complete UTF-8 files can be edited here."}
          </p>
        )}
        {history}
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 pb-3 text-ui">
      {draft && <h3 className="pt-3 font-display font-semibold">{draft.section ?? "Edit plan"}</h3>}
      {write.error && <Outcome error={write.error} />}
      {send.error && <Outcome error={send.error} />}
      {draft ? (
        <>
          <p className="text-micro text-ink-muted">
            {draft.section === "Responsibilities"
              ? "Describe the scope, permitted actions, triggers and escalation rules. Saving doesn't grant access or start a schedule."
              : draft.section === "Scratchpad"
                ? "Keep temporary ideas and working notes here."
                : "Use - [ ] for tasks. Keep ideas and standing responsibilities under their headings."}
          </p>
          <textarea
            className={`${field} min-h-48 flex-1 font-mono text-micro`}
            aria-label={draft.section ?? "Plan Markdown"}
            disabled={busy}
            value={draft.content}
            onChange={(e) => setDraft({ ...draft, content: e.target.value })}
          />
          {draft.etag !== version.etag && (
            <div role="alert" className="text-warning-ink">
              This plan changed elsewhere. Copy your edits, cancel and merge them with the new version.
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{version.content}</pre>
            </div>
          )}
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={busy || draft.etag !== version.etag}
              onClick={() => save(draft)}
            >
              Save plan
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                write.reset();
                setDraft(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="sticky top-0 z-10 flex shrink-0 items-center gap-1 bg-frame pb-1 pt-3">
            <QuickTask plan={plan} />
            <button
              type="button"
              aria-label="Edit Markdown"
              title="Edit Markdown"
              className="grid size-9 place-items-center rounded-sm text-ink-muted hover:bg-wash"
              disabled={busy}
              onClick={() => {
                write.reset();
                setDraft(version);
              }}
            >
              <PencilSquareIcon className="size-5" />
            </button>
          </div>
          {live}
          {tasks.length > 0 && (
            <section aria-label="To-do">
              <h3 className="flex items-center gap-2 px-1 py-1 text-micro font-semibold text-ink-muted">
                <span className="size-2 rounded-full border border-splash" />
                To-do <span className="font-mono font-normal text-ink-subtle">{tasks.length - done}</span>
                <span className="ml-auto text-ink-subtle font-normal">
                  {done}/{tasks.length} done
                </span>
              </h3>
              <ul className="divide-y divide-line">
                {tasks.map((t) => (
                  <li className="flex flex-wrap items-center gap-2 px-1 py-1" key={t.line}>
                    <label className="flex min-w-0 flex-1 items-start gap-2">
                      <input
                        className="mt-0.5 size-4 shrink-0 accent-splash"
                        type="checkbox"
                        checked={t.done}
                        disabled={busy}
                        onChange={() => plan.toggle(t)}
                      />
                      <span
                        className={`break-words [overflow-wrap:anywhere] ${t.done ? "text-ink-subtle line-through" : ""}`}
                      >
                        {t.text}
                      </span>
                    </label>
                    {t.link ? (
                      <Link className="link" to={t.link}>
                        Open job
                      </Link>
                    ) : (
                      !t.done && (
                        <Button
                          className="!px-1.5 !py-1 !text-micro"
                          size="sm"
                          variant="ghost"
                          disabled={paused || send.isPending}
                          onClick={() => {
                            send.reset();
                            setDispatch(t);
                          }}
                        >
                          Delegate <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
                        </Button>
                      )
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {dispatch && (
            <div className="rounded-md bg-well p-3">
              <p className="break-words">Ask Director to organize and start “{dispatch.text}”?</p>
              <div className="mt-2 flex gap-2">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    paused ||
                    send.isPending ||
                    !tasks.some((t) => t.text === dispatch.text && !t.done && !t.link)
                  }
                  onClick={() =>
                    send.mutate({
                      jobId,
                      message: {
                        text: `Please take on this planned task from ${path}: ${JSON.stringify(dispatch.text)}. Check for existing work first, confirm unclear scope, then delegate in the right space. Link the job on the matching task and verify the outcome before checking it off.`,
                      },
                    })
                  }
                >
                  Send to Director
                </Button>
                <Button size="sm" disabled={send.isPending} onClick={() => setDispatch(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {send.isSuccess && <p role="status">Sent to Director. Follow progress in chat.</p>}
          {history}
          <details className="group/notes mt-1 border-t border-line">
            <summary className="flex cursor-pointer list-none items-center gap-2 py-2 text-ui text-ink-muted hover:text-ink [&::-webkit-details-marker]:hidden">
              <DocumentTextIcon className="size-4" />
              Notes and responsibilities
              <ChevronDownIcon className="ml-auto size-4 -rotate-90 group-open/notes:rotate-0" />
            </summary>
            <div className="flex flex-col gap-1">
              {version.content
                .split("\n")
                .filter((line, i) => !taskLines.has(i) && !/^# To do\s*$/i.test(line))
                .join("\n")
                .split(/^# /m)
                .map((section) => section.trim())
                .filter(Boolean)
                .map((section) => {
                  const [heading, ...body] = section.split("\n");
                  const text = body.join("\n").trim();
                  return (
                    <div key={section} className="rounded-md bg-well p-3">
                      <div className="flex flex-wrap items-center justify-between gap-1">
                        <h4 className="break-words font-medium">{heading}</h4>
                        {(heading === "Scratchpad" || heading === "Responsibilities") && (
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
                            Edit
                          </Button>
                        )}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-ink-muted">
                        {text ||
                          (heading === "Scratchpad"
                            ? "Keep ideas and working notes here."
                            : heading === "Responsibilities"
                              ? "No standing responsibilities recorded."
                              : "")}
                      </p>
                      {heading === "Responsibilities" && text && (
                        <Button
                          size="sm"
                          className="mt-2"
                          disabled={paused || send.isPending || busy}
                          onClick={() =>
                            send.mutate({
                              jobId,
                              message: {
                                text: `Review the Responsibilities section in ${path} against current resources and existing automations. Report gaps and suggest a maintenance plan with review dates. Read only. Ask me before making changes or scheduling anything.`,
                              },
                            })
                          }
                        >
                          Review with Director
                        </Button>
                      )}
                    </div>
                  );
                })}
            </div>
            <p className="break-all pt-2 font-mono text-micro text-ink-subtle">{path}</p>
          </details>
        </>
      )}
    </div>
  );
}
