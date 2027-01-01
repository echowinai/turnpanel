import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftRightIcon,
  CheckCircleIcon,
  CheckIcon,
  ClipboardDocumentCheckIcon,
  EyeIcon,
  PencilSquareIcon,
  PlusIcon,
  ScaleIcon,
  SparklesIcon,
  TrashIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { InboxTask, InboxTaskKind, InboxTaskPriority, InboxTaskStatus, Space } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { toolKey, useToolMutation } from "../api/hooks";
import { Button, field, IconButton } from "../design/button";
import { Outcome, Select } from "../design/kit";
import { Time } from "../design/time";
import { useReviewTarget } from "../jobs/useReviewTarget";
import { safeRoute } from "./notify";

interface InboxKanbanBoardProps {
  tasks: readonly InboxTask[];
  spaces?: readonly Space[] | undefined;
  spaceId?: string | undefined;
  compact?: boolean | undefined;
  onExpandBoard?: (() => void) | undefined;
}

const COLUMNS: readonly {
  id: InboxTaskStatus;
  label: string;
  dot: string;
  empty: string;
}[] = [
  {
    id: "needs_action",
    label: "Needs action",
    dot: "bg-warning",
    empty: "Nothing waiting on your decision or input.",
  },
  {
    id: "backlog",
    label: "Backlog",
    dot: "bg-sky",
    empty: "Collected feedback and follow-ups land here.",
  },
  {
    id: "in_progress",
    label: "In progress",
    dot: "bg-accent",
    empty: "Drag or move cards you are working through here.",
  },
  {
    id: "done",
    label: "Done",
    dot: "bg-ink-subtle",
    empty: "Resolved items and your responses appear here.",
  },
];

const KIND_META: Record<InboxTaskKind, { label: string; tone: string; Icon: typeof ScaleIcon }> = {
  decision: { label: "Decision", tone: "bg-warning/15 text-warning-ink", Icon: ScaleIcon },
  feedback: { label: "Feedback", tone: "bg-sky/15 text-sky", Icon: ChatBubbleLeftRightIcon },
  input: { label: "Input", tone: "bg-accent/15 text-accent-deep", Icon: PencilSquareIcon },
  review: { label: "Review", tone: "bg-sky/15 text-sky", Icon: EyeIcon },
  task: { label: "Task", tone: "bg-wash text-ink-muted", Icon: ClipboardDocumentCheckIcon },
};

const KIND_FILTERS: readonly { value: "all" | InboxTaskKind; label: string }[] = [
  { value: "all", label: "All" },
  { value: "decision", label: "Decisions" },
  { value: "feedback", label: "Feedback" },
  { value: "input", label: "Input" },
  { value: "review", label: "Reviews" },
  { value: "task", label: "Tasks" },
];

export function InboxKanbanBoard({
  tasks,
  spaces = [],
  spaceId,
  compact = false,
  onExpandBoard,
}: InboxKanbanBoardProps) {
  const client = useQueryClient();
  const [kindFilter, setKindFilter] = useState<"all" | InboxTaskKind>("all");
  const location = useLocation();
  useEffect(() => {
    if (new URLSearchParams(location.search).has("task")) setKindFilter("all");
  }, [location.key, location.search]);
  const [adding, setAdding] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newKind, setNewKind] = useState<InboxTaskKind>("task");
  const [newPriority, setNewPriority] = useState<InboxTaskPriority>("normal");
  const [newSpace, setNewSpace] = useState<string>(spaceId ?? "");
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropCol, setDropCol] = useState<InboxTaskStatus | null>(null);

  const invalidate = () => {
    void client.invalidateQueries({ queryKey: toolKey("inbox.tasks.list", null) });
  };

  const create = useToolMutation("inbox.tasks.create", {
    onSuccess: () => {
      setNewTitle("");
      setNewDesc("");
      setNewKind("task");
      setNewPriority("normal");
      setAdding(false);
      invalidate();
    },
  });
  const update = useToolMutation("inbox.tasks.update", { onSuccess: invalidate });
  const remove = useToolMutation("inbox.tasks.delete", { onSuccess: invalidate });

  const spaceNames = new Map(spaces.map((s) => [s.id, s.name]));
  const filtered = tasks.filter((t) => kindFilter === "all" || t.kind === kindFilter);
  const visibleColumns = compact
    ? COLUMNS.filter((c) => c.id !== "done" || filtered.some((t) => t.status === "done"))
    : COLUMNS;

  const submitNew = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    create.mutate({
      title: newTitle.trim(),
      ...(newDesc.trim() ? { description: newDesc.trim() } : {}),
      kind: newKind,
      priority: newPriority,
      ...(newSpace ? { spaceId: newSpace } : {}),
    });
  };

  const moveCard = (taskId: string, status: InboxTaskStatus) => {
    const existing = tasks.find((t) => t.id === taskId);
    if (!existing || existing.status === status) return;
    update.mutate({ taskId, status });
  };

  return (
    <section aria-label="Action board" className="flex flex-col gap-3">
      {/* Board toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="Filter backlog by kind">
          {KIND_FILTERS.map((f) => {
            const active = kindFilter === f.value;
            const count =
              f.value === "all"
                ? tasks.filter((t) => t.status !== "done").length
                : tasks.filter((t) => t.kind === f.value && t.status !== "done").length;
            return (
              <button
                key={f.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setKindFilter(f.value)}
                className={`inline-flex h-7 items-center gap-1.5 rounded-sm px-2.5 text-micro transition-colors duration-[140ms] ${
                  active ? "bg-well font-medium text-ink" : "text-ink-muted hover:bg-wash hover:text-ink"
                }`}
              >
                <span>{f.label}</span>
                {count > 0 ? (
                  <span className="font-mono text-micro text-ink-subtle tabular-nums">{count}</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {compact && onExpandBoard ? (
            <Button size="sm" variant="ghost" onClick={onExpandBoard}>
              Full board
            </Button>
          ) : null}
          <Button size="sm" variant={adding ? "neutral" : "primary"} onClick={() => setAdding((v) => !v)}>
            {adding ? (
              <>
                <XMarkIcon aria-hidden="true" className="size-3.5" />
                Cancel
              </>
            ) : (
              <>
                <PlusIcon aria-hidden="true" className="size-3.5" />
                Add task
              </>
            )}
          </Button>
        </div>
      </div>

      {create.error ? <Outcome error={create.error} /> : null}
      {update.error ? <Outcome error={update.error} /> : null}
      {remove.error ? <Outcome error={remove.error} /> : null}

      {/* Inline quick-add form */}
      {adding ? (
        <form onSubmit={submitNew} className="space-y-2.5 rounded-md border border-line bg-well p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              required
              aria-label="Task title"
              placeholder="What needs a decision, feedback, or action?"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              className={`${field} !h-9 min-w-[220px] flex-1`}
            />
            <Select<InboxTaskKind>
              size="sm"
              width="w-32"
              label="Kind"
              value={newKind}
              onValueChange={setNewKind}
              options={[
                { value: "decision", label: "Decision" },
                { value: "feedback", label: "Feedback" },
                { value: "input", label: "Input" },
                { value: "review", label: "Review" },
                { value: "task", label: "Task" },
              ]}
            />
            <Select<InboxTaskPriority>
              size="sm"
              width="w-28"
              label="Priority"
              value={newPriority}
              onValueChange={setNewPriority}
              options={[
                { value: "urgent", label: "Urgent" },
                { value: "normal", label: "Normal" },
                { value: "low", label: "Low" },
              ]}
            />
            {!spaceId && spaces.length > 0 ? (
              <Select<string>
                size="sm"
                width="w-36"
                label="Space"
                value={newSpace}
                onValueChange={setNewSpace}
                options={[
                  { value: "", label: "Any space" },
                  ...spaces.map((s) => ({ value: s.id, label: s.name })),
                ]}
              />
            ) : null}
          </div>
          <textarea
            rows={2}
            aria-label="Task details"
            placeholder="Context, options, or links (optional)"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            className={`${field} h-auto min-h-14 w-full resize-y py-2`}
          />
          <div className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" type="button" onClick={() => setAdding(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" disabled={create.isPending || !newTitle.trim()}>
              {create.isPending ? "Adding…" : "Add to board"}
            </Button>
          </div>
        </form>
      ) : null}

      {/* Responsive Kanban columns (no horizontal scroll) */}
      <div
        className={`grid grid-cols-1 gap-3 ${
          visibleColumns.length === 4 ? "md:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-3"
        }`}
      >
        {visibleColumns.map((col) => {
          const colTasks = filtered.filter((t) => t.status === col.id);
          const isDropTarget = dropCol === col.id && dragId !== null;
          return (
            <section
              key={col.id}
              aria-label={col.label}
              data-kanban-column={col.id}
              onDragOver={(e) => {
                e.preventDefault();
                if (dropCol !== col.id) setDropCol(col.id);
              }}
              onDragLeave={() => {
                if (dropCol === col.id) setDropCol(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                const id = e.dataTransfer.getData("text/plain") || dragId;
                setDropCol(null);
                setDragId(null);
                if (id) moveCard(id, col.id);
              }}
              className={`flex min-h-[160px] flex-col gap-2 rounded-md border p-2.5 transition-colors duration-[140ms] ${
                isDropTarget
                  ? "border-accent bg-[color-mix(in_oklab,var(--color-accent)_6%,var(--color-sheet))]"
                  : "border-line bg-sheet"
              }`}
            >
              <div className="flex items-center justify-between gap-2 px-1 py-0.5">
                <div className="flex items-center gap-2">
                  <span aria-hidden="true" className={`size-2 rounded-full ${col.dot}`} />
                  <h3 className="text-micro font-semibold text-ink">{col.label}</h3>
                </div>
                <span className="font-mono text-micro text-ink-subtle tabular-nums">{colTasks.length}</span>
              </div>

              {colTasks.length === 0 ? (
                <div className="flex flex-1 items-center justify-center rounded-sm border border-dashed border-line/70 px-3 py-5 text-center text-micro text-ink-subtle">
                  {col.empty}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {colTasks.map((task) => (
                    <KanbanCard
                      key={task.id}
                      task={task}
                      spaceName={task.spaceId ? spaceNames.get(task.spaceId) : undefined}
                      busy={update.isPending || remove.isPending}
                      onDragStart={() => setDragId(task.id)}
                      onDragEnd={() => {
                        setDragId(null);
                        setDropCol(null);
                      }}
                      onMove={(status) => moveCard(task.id, status)}
                      onRespond={(response) => update.mutate({ taskId: task.id, status: "done", response })}
                      onDelete={() => remove.mutate({ taskId: task.id })}
                    />
                  ))}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </section>
  );
}

function KanbanCard({
  task,
  spaceName,
  busy,
  onDragStart,
  onDragEnd,
  onMove,
  onRespond,
  onDelete,
}: {
  task: InboxTask;
  spaceName?: string | undefined;
  busy: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onMove: (status: InboxTaskStatus) => void;
  onRespond: (response: string) => void;
  onDelete: () => void;
}) {
  const reviewTarget = useReviewTarget<HTMLElement>("task", task.id);
  const [responding, setResponding] = useState(false);
  const [draft, setDraft] = useState(task.response ?? "");
  const meta = KIND_META[task.kind];
  const KindIcon = meta.Icon;
  const route = safeRoute(task.linkRoute ?? undefined);
  const isDone = task.status === "done";

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onRespond(draft.trim());
    setResponding(false);
  };

  return (
    <article
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", task.id);
        e.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      ref={reviewTarget}
      tabIndex={-1}
      data-inbox-task={task.id}
      className={`group flex flex-col gap-2 rounded-md border border-line bg-well p-3 transition-colors duration-[140ms] hover:border-line-strong ${
        isDone ? "opacity-80" : ""
      }`}
    >
      {/* Top badges row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded-xs px-1.5 py-0.5 text-micro font-medium ${meta.tone}`}
          >
            <KindIcon aria-hidden="true" className="size-3" />
            {meta.label}
          </span>
          {task.priority === "urgent" && !isDone ? (
            <span className="rounded-xs bg-danger/15 px-1.5 py-0.5 text-micro font-medium text-danger">
              Urgent
            </span>
          ) : null}
          {task.createdBy === "director" ? (
            <span
              className="inline-flex items-center gap-1 text-micro text-ink-subtle"
              title="Added by Director"
            >
              <SparklesIcon aria-hidden="true" className="size-3 text-accent" />
              Director
            </span>
          ) : null}
        </div>
        <Time iso={task.updatedAt} className="shrink-0 text-micro text-ink-subtle" />
      </div>

      {/* Title & description */}
      <div>
        <h4
          className={`text-ui font-medium leading-snug ${isDone ? "text-ink-muted line-through" : "text-ink"}`}
        >
          {task.title}
        </h4>
        {task.description ? (
          <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-micro text-ink-muted">
            {task.description}
          </p>
        ) : null}
      </div>

      {/* Recorded response when done */}
      {task.response && !responding ? (
        <div className="rounded-xs border border-line bg-sheet px-2.5 py-1.5 text-micro text-ink">
          <span className="font-medium text-ink-muted">Your response: </span>
          {task.response}
        </div>
      ) : null}

      {/* Context links */}
      {spaceName || route ? (
        <div className="flex flex-wrap items-center gap-2 text-micro text-ink-subtle">
          {spaceName ? <span className="font-medium text-ink-muted">{spaceName}</span> : null}
          {route ? (
            <Link to={route} className="inline-flex items-center gap-1 text-accent-deep hover:underline">
              <span>Open context</span>
              <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3" />
            </Link>
          ) : null}
        </div>
      ) : null}

      {/* Inline response drawer */}
      {responding ? (
        <form onSubmit={submit} className="space-y-2 border-t border-line pt-2">
          <textarea
            rows={2}
            aria-label={`Response for ${task.title}`}
            placeholder={
              task.createdBy === "director"
                ? "Your decision, feedback, or input (sent straight to Director)…"
                : "Add a note or decision…"
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className={`${field} h-auto min-h-14 w-full resize-y py-1.5 text-micro`}
          />
          <div className="flex items-center justify-between gap-2">
            <Button size="sm" variant="ghost" type="button" onClick={() => setResponding(false)}>
              Cancel
            </Button>
            <Button size="sm" variant="primary" type="submit" disabled={busy}>
              <CheckIcon aria-hidden="true" className="size-3.5" />
              {task.createdBy === "director" ? "Send & resolve" : "Mark done"}
            </Button>
          </div>
        </form>
      ) : (
        /* Action footer */
        <div className="flex items-center justify-between gap-1.5 border-t border-line/70 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {!isDone ? (
              <>
                <Button
                  size="sm"
                  variant={task.status === "needs_action" ? "primary" : "neutral"}
                  disabled={busy}
                  onClick={() => setResponding(true)}
                >
                  {task.kind === "decision"
                    ? "Decide"
                    : task.kind === "feedback"
                      ? "Give feedback"
                      : task.kind === "input"
                        ? "Provide input"
                        : "Resolve"}
                </Button>
                {task.status === "backlog" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onMove("in_progress")}
                    className="rounded-xs px-1.5 py-1 text-micro text-ink-muted hover:bg-wash hover:text-ink"
                  >
                    Start
                  </button>
                ) : task.status === "needs_action" ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onMove("in_progress")}
                    className="rounded-xs px-1.5 py-1 text-micro text-ink-muted hover:bg-wash hover:text-ink"
                  >
                    In progress
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onMove("done")}
                    className="inline-flex items-center gap-1 rounded-xs px-1.5 py-1 text-micro text-accent-deep hover:bg-wash"
                  >
                    <CheckCircleIcon aria-hidden="true" className="size-3.5" />
                    Done
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onMove("backlog")}
                className="inline-flex items-center gap-1 rounded-xs px-1.5 py-1 text-micro text-ink-muted hover:bg-wash hover:text-ink"
              >
                <ArrowPathIcon aria-hidden="true" className="size-3" />
                Reopen
              </button>
            )}
          </div>
          <IconButton
            label={`Delete ${task.title}`}
            disabled={busy}
            onClick={onDelete}
            className="!size-7 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100"
          >
            <TrashIcon aria-hidden="true" className="size-3.5" />
          </IconButton>
        </div>
      )}
    </article>
  );
}
