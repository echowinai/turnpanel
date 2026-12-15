import {
  ArchiveBoxArrowDownIcon,
  ArrowUturnLeftIcon,
  BookmarkIcon,
  ClipboardDocumentIcon,
  ClockIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { memoryTools } from "@turnpanel/api";
import { type ReactNode, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { copyText } from "../design/clipboard";
import { HighlightRanges } from "../design/Highlight";
import {
  Callout,
  Chip,
  EmptyState,
  Labeled,
  Loaded,
  Outcome,
  Page,
  Select,
  SettingRow,
  SettingsList,
  Switch,
} from "../design/kit";
import { RowMenu } from "../design/row-menu";
import { SearchField } from "../design/search-field";
import { Segmented } from "../design/segmented";
import { type FuzzyMatch, fuzzySearch } from "../palette/fuzzy";
import { backgroundAgentSettingsPath } from "../settings/background-agent-link";
import { useSpace } from "../spaces/SpaceLayout";

type MemoryKind = memoryTools.MemoryKind;
type Entry = memoryTools.MemoryEntry;

const KINDS: { value: MemoryKind; label: string }[] = [
  { value: "about-you", label: "About you" },
  { value: "preference", label: "Preference" },
  { value: "project", label: "Project" },
  { value: "reference", label: "Reference" },
];
const kindLabel = (k: MemoryKind) => KINDS.find((x) => x.value === k)?.label ?? k;
const KIND_TONE: Record<MemoryKind, "splash" | "success" | "info" | "neutral"> = {
  "about-you": "splash",
  preference: "success",
  project: "info",
  reference: "neutral",
};

const BODY_MAX = 8000;
const DESCRIPTION_MAX = 300;

type Tab = "memories" | "archived" | "settings";
const isTab = (v: string | null): v is Tab => v === "memories" || v === "archived" || v === "settings";

/** A file name for a new memory, from the words of its description: `release-owner`, at most 60 characters. */
export function nameFrom(description: string): string {
  return description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
}

// Heroicons has no pushpin: a small inline glyph, filled when pinned (as in v1).
function PinGlyph({ filled }: { filled: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className="size-4"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <g transform="rotate(45 12 12)">
        <path d="M9 3h6a1 1 0 0 1 1 1v.5a2 2 0 0 1-1 1.73V11l2.2 1.1a1 1 0 0 1 .55.9V14a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1v-1a1 1 0 0 1 .55-.9L9.75 11V6.23A2 2 0 0 1 8.75 4.5V4a1 1 0 0 1 1-1Z" />
        <path d="M12.25 15v6" />
      </g>
    </svg>
  );
}

interface Draft {
  name: string;
  description: string;
  body: string;
  kind: MemoryKind;
}

/**
 * The in-place editor. Nothing saves until Save: a stray keystroke never rewrites a memory jobs read, and
 * Cancel leaves the file exactly as it was. A new memory also asks for a name (made from the description).
 */
function MemoryEditor({
  initial,
  isNew,
  saving,
  error,
  onSave,
  onCancel,
}: {
  initial: Draft;
  isNew: boolean;
  saving: boolean;
  error: Error | null;
  onSave: (draft: Draft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(initial);
  const [named, setNamed] = useState(false);
  const changed =
    isNew ||
    draft.body.trim() !== initial.body.trim() ||
    draft.description.trim() !== initial.description.trim() ||
    draft.kind !== initial.kind;
  const name = isNew && !named ? nameFrom(draft.description) : draft.name;
  const ready = draft.body.trim() !== "" && draft.description.trim() !== "" && (!isNew || name !== "");
  return (
    <form
      aria-label={isNew ? "New memory" : `Edit ${initial.name}`}
      className="flex flex-col gap-3 px-3 py-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready && changed) onSave({ ...draft, name });
      }}
    >
      <Labeled label="Memory text" hint="Facts worth keeping. Passwords and keys are refused.">
        <textarea
          // biome-ignore lint/a11y/noAutofocus: the editor opens because the person asked to edit
          autoFocus
          rows={4}
          maxLength={BODY_MAX}
          className={`${field} h-auto min-h-24 resize-y py-3`}
          value={draft.body}
          onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
        />
      </Labeled>
      <div className="flex flex-col gap-3 sm:flex-row">
        <div className="min-w-0 flex-1">
          <Labeled label="One-line description" hint="What jobs see in the index. Say when it matters.">
            <input
              className={field}
              maxLength={DESCRIPTION_MAX}
              value={draft.description}
              placeholder={draft.body.split(/[.!?\n]/)[0]?.slice(0, 80) ?? ""}
              onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
            />
          </Labeled>
        </div>
        <div className="sm:w-44">
          <Labeled label="Kind">
            <Select
              label="Kind"
              value={draft.kind}
              options={KINDS}
              onValueChange={(kind) => setDraft((d) => ({ ...d, kind }))}
            />
          </Labeled>
        </div>
      </div>
      {isNew ? (
        <Labeled label="Name" hint="The file name: lowercase letters, digits, dots, dashes and underscores.">
          <input
            className={`${field} font-mono`}
            value={name}
            onChange={(e) => {
              setNamed(true);
              setDraft((d) => ({ ...d, name: e.target.value.toLowerCase() }));
            }}
          />
        </Labeled>
      ) : null}
      <Outcome error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" size="sm" disabled={saving || !ready || !changed}>
          {saving ? "Saving" : "Save"}
        </Button>
        <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

interface Hit {
  item: Entry;
  description?: FuzzyMatch | undefined;
  name?: FuzzyMatch | undefined;
}

/** One memory: the hook, its kind and the actions; it turns into the editor when you edit it. */
function MemoryRow({
  entry,
  hit,
  mayChange,
  mayForget,
  onChanged,
}: {
  entry: Entry;
  hit: Hit;
  mayChange: boolean;
  mayForget: boolean;
  onChanged: () => void;
}) {
  const space = useSpace();
  const save = useToolMutation("memory.save", { space: space.id });
  const archive = useToolMutation("memory.archive", { space: space.id });
  const restore = useToolMutation("memory.restore", { space: space.id });
  const forget = useToolMutation("memory.forget", { space: space.id });
  const mayReadHistory = useCan(space)("memory.history");
  const [showHistory, setShowHistory] = useState(false);
  const versions = useTool(
    "memory.history",
    { name: entry.name },
    {
      space: space.id,
      enabled: showHistory && mayReadHistory,
    },
  );
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const failure = archive.error ?? restore.error ?? forget.error ?? save.error;

  if (editing) {
    return (
      <li className="rounded-sm bg-wash">
        <MemoryEditor
          isNew={false}
          initial={{ name: entry.name, description: entry.description, body: entry.body, kind: entry.kind }}
          saving={save.isPending}
          error={save.error}
          onCancel={() => {
            setEditing(false);
            save.reset();
          }}
          onSave={(d) =>
            save.mutate(
              { name: entry.name, description: d.description.trim(), kind: d.kind, body: d.body.trim() },
              {
                onSuccess: () => {
                  setEditing(false);
                  onChanged();
                },
              },
            )
          }
        />
      </li>
    );
  }

  const showBody = entry.body.trim() !== entry.description.trim();
  const done = { onSuccess: onChanged };
  return (
    <RowMenu
      as="li"
      className="rounded-sm"
      label={`${entry.name} actions`}
      menu={() => [
        mayChange &&
          !entry.archived && {
            kind: "action",
            id: "edit",
            label: "Edit",
            icon: PencilIcon,
            onSelect: () => setEditing(true),
          },
        mayChange &&
          !entry.archived && {
            kind: "action",
            id: "pin",
            label: entry.pinned ? "Unpin" : "Pin",
            icon: BookmarkIcon,
            onSelect: () => save.mutate({ name: entry.name, pinned: !entry.pinned }, done),
          },
        {
          kind: "action",
          id: "copy",
          label: "Copy name",
          icon: ClipboardDocumentIcon,
          onSelect: () => void copyText(entry.name, "Memory name"),
        },
        mayChange &&
          (entry.archived
            ? {
                kind: "action",
                id: "restore",
                label: "Restore",
                icon: ArrowUturnLeftIcon,
                onSelect: () => restore.mutate({ name: entry.name }, done),
              }
            : {
                kind: "action",
                id: "archive",
                label: "Archive",
                icon: ArchiveBoxArrowDownIcon,
                onSelect: () => archive.mutate({ name: entry.name }, done),
              }),
        mayReadHistory && {
          kind: "action",
          id: "history",
          label: showHistory ? "Hide version history" : "Show version history",
          icon: ClockIcon,
          onSelect: () => setShowHistory((value) => !value),
        },
        mayForget && { kind: "separator" },
        mayForget && {
          kind: "action",
          id: "forget",
          label: "Delete",
          icon: TrashIcon,
          tone: "danger",
          onSelect: () => setConfirming(true),
        },
      ]}
    >
      <div className="group flex items-start gap-3 rounded-sm px-3 py-3 hover:bg-wash">
        {!entry.archived ? (
          <button
            type="button"
            aria-label={entry.pinned ? `Unpin ${entry.name}` : `Pin ${entry.name}`}
            aria-pressed={entry.pinned}
            title={entry.pinned ? "Unpin" : "Pin"}
            disabled={!mayChange || save.isPending}
            onClick={() => save.mutate({ name: entry.name, pinned: !entry.pinned }, done)}
            className={`mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm hover:bg-sheet disabled:cursor-default coarse:size-9 ${entry.pinned ? "text-splash-ink" : "text-ink-muted opacity-60 group-hover:opacity-100 coarse:opacity-100"}`}
          >
            <PinGlyph filled={entry.pinned} />
          </button>
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="break-words text-ui leading-snug text-ink">
            <HighlightRanges text={entry.description} ranges={hit.description?.ranges} />
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <span className="break-all font-mono text-micro text-ink-subtle">
              <HighlightRanges text={entry.name} ranges={hit.name?.ranges} />
            </span>
            <Chip tone={KIND_TONE[entry.kind]}>{kindLabel(entry.kind)}</Chip>
          </div>
          {showBody ? (
            <p className="mt-2 whitespace-pre-wrap break-words text-ui text-ink-muted">{entry.body}</p>
          ) : null}
          {showHistory && mayReadHistory ? (
            <Loaded query={versions} label="Loading version history">
              {({ items }) => (
                <div className="my-2 flex flex-col gap-2">
                  {items.length === 0 ? (
                    <p className="text-micro text-ink-muted">No saved versions.</p>
                  ) : null}
                  {items.map((item, index) => (
                    <details key={`${item.savedAt}:${index}`} className="rounded-md bg-well p-2">
                      <summary className="cursor-pointer text-micro">
                        {new Date(item.savedAt).toLocaleString()}
                      </summary>
                      <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap text-micro">
                        {item.content}
                      </pre>
                    </details>
                  ))}
                </div>
              )}
            </Loaded>
          ) : null}
          {confirming ? (
            <div
              role="alertdialog"
              aria-label={`Delete ${entry.name}`}
              className="mt-2 flex flex-wrap items-center gap-2"
            >
              <span className="text-ui text-ink">
                {entry.archived ? "Delete this for good?" : "Delete this memory? Jobs stop seeing it."}
              </span>
              <Button
                size="sm"
                variant="danger"
                disabled={forget.isPending}
                onClick={() => forget.mutate({ name: entry.name, archived: entry.archived }, done)}
              >
                Delete
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                Cancel
              </Button>
            </div>
          ) : null}
          {failure ? <Outcome error={failure} /> : null}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {mayChange && entry.archived ? (
            <RowAction
              label={`Restore ${entry.name}`}
              onClick={() => restore.mutate({ name: entry.name }, done)}
            >
              <ArrowUturnLeftIcon className="size-4" />
            </RowAction>
          ) : null}
          {mayChange && !entry.archived ? (
            <>
              <RowAction label={`Edit ${entry.name}`} onClick={() => setEditing(true)}>
                <PencilIcon className="size-4" />
              </RowAction>
              <RowAction
                label={`Archive ${entry.name}`}
                onClick={() => archive.mutate({ name: entry.name }, done)}
              >
                <ArchiveBoxArrowDownIcon className="size-4" />
              </RowAction>
            </>
          ) : null}
          {mayForget ? (
            <RowAction
              label={`Delete ${entry.name}`}
              expanded={confirming}
              onClick={() => setConfirming((v) => !v)}
            >
              <TrashIcon className="size-4" />
            </RowAction>
          ) : null}
        </div>
      </div>
    </RowMenu>
  );
}

function RowAction({
  label,
  onClick,
  expanded,
  children,
}: {
  label: string;
  onClick: () => void;
  expanded?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-expanded={expanded}
      onClick={onClick}
      className="inline-flex size-8 items-center justify-center rounded-sm text-ink-muted hover:bg-sheet hover:text-ink coarse:size-11"
    >
      {children}
    </button>
  );
}

function MemorySettings({ spaceId }: { spaceId: string }) {
  const space = useSpace();
  const can = useCan(space);
  const client = useQueryClient();
  const settings = useTool("memory.settings.get", {}, { space: spaceId });
  const set = useToolMutation("memory.settings.set", {
    space: spaceId,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool"] }),
  });
  const mayChange = can("memory.settings.set");
  return (
    <div className="flex flex-col gap-3">
      <Loaded query={settings} label="Loading memory settings">
        {(s) => (
          <SettingsList label="Memory settings">
            <SettingRow
              label="Give memory to jobs"
              hint="When off, jobs start without the memory index or pinned memories, and nothing is read for them. The files stay as they are."
            >
              <Switch
                label="Give memory to jobs"
                checked={s.inject}
                disabled={!mayChange || set.isPending}
                onCheckedChange={(inject) => set.mutate({ inject })}
              />
            </SettingRow>
            <SettingRow
              label="Search past jobs"
              hint="Let agents search earlier jobs in this space. Your own search is not affected."
            >
              <Switch
                label="Search past jobs"
                checked={s.pastJobSearch}
                disabled={!mayChange || set.isPending}
                onCheckedChange={(pastJobSearch) => set.mutate({ pastJobSearch })}
              />
            </SettingRow>
            <SettingRow
              label="Review completed turns"
              hint={
                space.kind === "director"
                  ? "Organize notes after 15 quiet minutes, check commitments daily and archive expired notes weekly. Learning from corrections also needs a background agent."
                  : "Batch corrections and verified fixes for shared memory and skill updates."
              }
            >
              <Switch
                label="Review completed turns"
                checked={s.curator}
                disabled={!mayChange || set.isPending}
                onCheckedChange={(curator) => set.mutate({ curator })}
              />
            </SettingRow>
            <SettingRow
              label="Background agent"
              hint="Choose which signed-in agent handles background work for this space."
            >
              <Link to={backgroundAgentSettingsPath(spaceId)} className="text-ui font-medium link">
                Configure
              </Link>
            </SettingRow>
          </SettingsList>
        )}
      </Loaded>
      <Outcome error={set.error} />
      {can("memory.maintenance.history") ? <MaintenanceHistory spaceId={spaceId} /> : null}
    </div>
  );
}

function MaintenanceHistory({ spaceId }: { spaceId: string }) {
  const [offset, setOffset] = useState(0);
  const limit = 10;
  const history = useTool("memory.maintenance.history", { offset, limit }, { space: spaceId });
  return (
    <SettingsList label="Background maintenance history">
      <div className="flex flex-col gap-3 p-3 sm:p-4">
        <h3 className="text-ui font-semibold">Background maintenance history</h3>
        <p className="text-micro text-ink-subtle">Chat logs are available for 30 days.</p>
        <Loaded query={history} label="Loading maintenance history">
          {({ items }) =>
            items.length === 0 ? (
              <p className="text-ui text-ink-muted">No maintenance runs on this page.</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {items.map((run) => (
                  <li key={`${run.jobId}:${run.seq}`}>
                    <details className="rounded-md bg-well p-3">
                      <summary className="cursor-pointer text-ui">
                        {run.reason === "director_idle"
                          ? "Memory consolidation"
                          : run.reason === "director_daily"
                            ? "Commitment review"
                            : run.reason === "director_weekly"
                              ? "Weekly cleanup"
                              : run.jobId
                                ? "Job review"
                                : "Scheduled review"}{" "}
                        · {new Date(run.createdAt).toLocaleString()} · {runLabel(run.status, run.reason)}
                      </summary>
                      {run.jobId ? (
                        <Link
                          className="mt-2 block text-micro link"
                          to={`/spaces/${spaceId}/jobs/${run.jobId}`}
                        >
                          Source job
                        </Link>
                      ) : null}
                      {run.inputTokens != null || run.outputTokens != null ? (
                        <p className="mt-2 text-micro text-ink-muted">
                          {[
                            run.inputTokens != null
                              ? `${run.inputTokens.toLocaleString()} input tokens`
                              : null,
                            run.outputTokens != null
                              ? `${run.outputTokens.toLocaleString()} output tokens`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}{" "}
                          reported
                        </p>
                      ) : null}
                      {run.estimatedTokens ? (
                        <p className="mt-2 text-micro text-ink-muted">
                          Estimated tokens {run.estimatedTokens.toLocaleString()}
                        </p>
                      ) : null}
                      {run.changes && run.changes !== '{"memories":[],"skillProposals":[]}' ? (
                        <MaintenanceMessage title="Changes" text={run.changes} />
                      ) : null}
                      {run.prompt || run.reply ? (
                        <div className="mt-3 flex flex-col gap-3">
                          {run.prompt ? <MaintenanceMessage title="Prompt" text={run.prompt} /> : null}
                          {run.reply ? <MaintenanceMessage title="Reply" text={run.reply} /> : null}
                        </div>
                      ) : (
                        <p className="mt-2 text-micro text-ink-subtle">No chat log available.</p>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
            )
          }
        </Loaded>
        {offset > 0 || history.data?.items.length === limit ? (
          <div className="flex gap-2">
            <Button disabled={offset === 0} onClick={() => setOffset(offset - limit)}>
              Previous
            </Button>
            <Button disabled={history.data?.items.length !== limit} onClick={() => setOffset(offset + limit)}>
              Next
            </Button>
          </div>
        ) : null}
      </div>
    </SettingsList>
  );
}

function runLabel(status: "pending" | "done" | "failed", reason?: string | null): string {
  if (status === "pending") return "Queued";
  if (status === "failed") return "Failed";
  if (reason === "batched") return "Included in a batch";
  if (reason === "no_signal") return "No new evidence";
  return "Complete";
}

function MaintenanceMessage({ title, text }: { title: string; text: string }) {
  return (
    <div>
      <h4 className="text-micro font-semibold">{title}</h4>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-micro">{text}</pre>
    </div>
  );
}

/** The space's memory (screens.md section 2): memories, the archive and the settings, as v1's Memory screen. */
export function MemoryPage() {
  const space = useSpace();
  const can = useCan(space);
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const asked = params.get("tab");
  const tab: Tab = isTab(asked) ? asked : "memories";
  const setTab = (next: Tab) =>
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        if (next === "memories") p.delete("tab");
        else p.set("tab", next);
        return p;
      },
      { replace: true },
    );

  const live = useTool("memory.list", { archived: false }, { space: space.id });
  const archived = useTool("memory.list", { archived: true }, { space: space.id });
  const settings = useTool("memory.settings.get", {}, { space: space.id });
  const set = useToolMutation("memory.settings.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["tool"] }),
  });
  const save = useToolMutation("memory.save", { space: space.id });
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const refresh = () => void client.invalidateQueries({ queryKey: ["tool"] });

  const mayChange = can("memory.save");
  const mayForget = can("memory.forget");
  const source = tab === "archived" ? archived : live;
  const items = source.data?.items;
  const ranked = useMemo<Hit[]>(() => {
    if (!items) return [];
    return fuzzySearch(items, query, {
      keys: [
        { get: (m) => m.description, name: "description", weight: 2 },
        { get: (m) => m.name, name: "name" },
        { get: (m) => m.body, name: "body" },
      ],
    }).map((r) => ({ item: r.item, description: r.matches.description, name: r.matches.name }));
  }, [items, query]);

  const injecting = settings.data?.inject ?? true;
  const heading = tab === "archived" ? "Archived" : "Memories";
  const searching = query.trim() !== "";

  return (
    <Page
      title={space.kind === "director" ? "Director memory" : "Memory"}
      description={
        tab === "archived"
          ? "Kept, but out of the index and search. Restore one to give it back to jobs."
          : space.kind === "director"
            ? "Private preferences, commitments and project notes. Pin important notes to prioritize them in Director’s limited context. Archived notes can be restored."
            : "Pinned memories go to every job at the start. The rest are found when a job needs them."
      }
      actions={
        <div className="flex items-center gap-2 text-ui text-ink-muted">
          {space.kind === "director" ? (
            <Link className="link" to="/director">
              Back to Director
            </Link>
          ) : null}
          <span aria-hidden="true">{injecting ? "On" : "Off"}</span>
          <Switch
            label="Give memory to jobs"
            checked={injecting}
            disabled={!can("memory.settings.set") || set.isPending || !settings.data}
            onCheckedChange={(inject) => set.mutate({ inject })}
          />
        </div>
      }
    >
      {!injecting ? (
        <Callout tone="warning">
          Memory is off: jobs start without it. What is stored here stays as it is.
        </Callout>
      ) : null}
      <Segmented
        label="Memory"
        segments={[
          { id: "memories", label: "Memories", count: live.data?.items.length },
          { id: "archived", label: "Archived", count: live.data?.archivedCount },
          { id: "settings", label: "Settings" },
        ]}
        value={tab}
        onChange={(t) => {
          setTab(t);
          setQuery("");
          setAdding(false);
        }}
      />
      {tab === "settings" ? (
        <MemorySettings spaceId={space.id} />
      ) : (
        <>
          <p className="text-micro text-ink-subtle">
            Files in <span className="font-mono">{source.data?.folder ?? "/space/memory"}</span>
            {tab === "archived" ? <span className="font-mono">/archive</span> : null}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <SearchField
              className="w-full sm:w-72"
              label="Search memory"
              value={query}
              onChange={setQuery}
              hint={undefined}
            />
            {searching && items ? (
              <span className="text-micro text-ink-subtle">
                {ranked.length} of {items.length}
              </span>
            ) : null}
            {tab === "memories" && mayChange ? (
              <Button className="sm:ml-auto" disabled={adding} onClick={() => setAdding(true)}>
                <PlusIcon aria-hidden="true" className="size-4" />
                Add a memory
              </Button>
            ) : null}
          </div>
          {adding ? (
            <div className="rounded-md bg-well">
              <MemoryEditor
                isNew
                initial={{ name: "", description: "", body: "", kind: "reference" }}
                saving={save.isPending}
                error={save.error}
                onCancel={() => {
                  setAdding(false);
                  save.reset();
                }}
                onSave={(d) =>
                  save.mutate(
                    { name: d.name, description: d.description.trim(), kind: d.kind, body: d.body.trim() },
                    {
                      onSuccess: () => {
                        setAdding(false);
                        refresh();
                      },
                    },
                  )
                }
              />
            </div>
          ) : null}
          <Loaded
            query={source}
            label={`Loading ${heading.toLowerCase()}`}
            empty={
              <EmptyState
                title={
                  tab === "archived" ? "Nothing is archived" : "This space doesn't remember anything yet"
                }
              >
                {tab === "archived"
                  ? "Archive a memory to keep it without showing it to jobs."
                  : "Add a fact worth keeping, or a harness will save one as it learns how you work."}
              </EmptyState>
            }
            isEmpty={(d) => d.items.length === 0 && !adding}
          >
            {() =>
              ranked.length === 0 ? (
                searching ? (
                  <p className="text-ui text-ink-muted">Nothing in memory matches that.</p>
                ) : null
              ) : (
                <ul aria-label={heading} className="flex flex-col">
                  {ranked.map((h) => (
                    <MemoryRow
                      key={`${h.item.archived ? "a" : "m"}:${h.item.name}`}
                      entry={h.item}
                      hit={h}
                      mayChange={mayChange}
                      mayForget={mayForget}
                      onChanged={refresh}
                    />
                  ))}
                </ul>
              )
            }
          </Loaded>
        </>
      )}
    </Page>
  );
}
