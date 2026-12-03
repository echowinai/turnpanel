import { MagnifyingGlassIcon } from "@heroicons/react/16/solid";
import {
  ArchiveBoxIcon,
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  CheckIcon,
  ClipboardDocumentIcon,
  LinkIcon,
  MapPinIcon,
  PencilIcon,
  TrashIcon,
  WindowIcon,
} from "@heroicons/react/24/outline";
import { useMutation } from "@tanstack/react-query";
import type { Job, Space } from "@turnpanel/api";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { usePublicAddress } from "../api/public-address";
import { useSession } from "../auth/session";
import { Button, field } from "../design/button";
import { copyText } from "../design/clipboard";
import {
  Check,
  ConfirmDialog,
  EmptyState,
  ErrorBlock,
  FormDialog,
  Page,
  RadioGroup,
  Select,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { useRowMenu } from "../design/row-menu";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { toast } from "../design/toast";
import { useSpaceViewer } from "../people/useWaitingFor";
import { type JobActions, useJobActions } from "../recents/actions";
import { inDesktopShell } from "../shell/desktop";
import { openInNewWindow } from "../shell/window-chrome";
import { pinFirst, useJobPins } from "../sidebar/pins";
import { HostBanner, HostMarker, onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { useJobPages, useLoadAtEnd } from "./job-pages";
import { ago, orderJobs, statusLook, waitingFor } from "./status";

export { StatusDot } from "../design/status-dot";
export { ago, orderJobs };

const OWNERS = [
  { value: "all", label: "Everyone" },
  { value: "mine", label: "Mine" },
] as const;

/** Same grid as a loaded row: a status column, the title, the readouts. */
function JobRowsSkeleton() {
  return (
    <ul aria-busy="true" aria-label="Loading jobs" className="flex flex-col">
      {Array.from({ length: 6 }, (_, i) => (
        <li key={i} className="flex min-h-12 items-center gap-3 px-3 py-1.5 coarse:min-h-14">
          <span className="skeleton size-3 shrink-0 rounded-full" />
          <span className="skeleton h-3.5 w-20 shrink-0" />
          <span className="skeleton h-3.5 flex-1" />
          <span className="skeleton hidden h-3 w-24 sm:block" />
        </li>
      ))}
    </ul>
  );
}

/**
 * All jobs (screens.md §2): this space's jobs, running and waiting first, as dense rows. Filter by owner,
 * harness and title; archived jobs are off until asked for.
 */
export function JobList() {
  const space = useSpace();
  const me = useSession().data;
  const can = useCan(space);
  const [archived, setArchived] = useState(false);
  const [earlierRuns, setEarlierRuns] = useState(false);
  const [harness, setHarness] = useState("");
  const [owner, setOwner] = useState<"all" | "mine">("all");
  const [query, setQuery] = useState("");
  // Paged, newest first, and loaded on as the list is scrolled; the owner filter is the server's so "Mine" pages
  // through the person's own jobs rather than everyone's.
  const jobs = useJobPages(
    {
      includeArchived: archived,
      includeSuperseded: earlierRuns,
      ...(owner === "mine" && me ? { ownerId: me.id } : {}),
    },
    { space: space.id },
  );
  const loadAtEnd = useLoadAtEnd(jobs.more);
  // Names come from the people who reach this space, which every member may read.
  const people = useTool("people.inSpace", {}, { space: space.id, staleTime: 60_000 });
  const names = new Map((people.data?.items ?? []).map((p) => [p.id, p.name]));
  const ownerName = (id: string) =>
    id === me?.id ? "You" : id === "space" ? "The space" : names.get(id) || "A teammate";
  const viewer = useSpaceViewer(space);

  // The same pins as the space panel's, kept by the server for this person.
  const { pins, isPinned, setPinned } = useJobPins(space.id);

  const items = jobs.items;
  const harnesses = [...new Set(items.map((j) => j.harness))].sort();
  const needle = query.trim().toLowerCase();
  const ordered = orderJobs(
    items.filter(
      (j) =>
        (!harness || j.harness === harness) &&
        (owner === "all" || j.ownerId === me?.id) &&
        (!needle || j.title.toLowerCase().includes(needle)),
    ),
  );
  const shown = pinFirst(ordered, pins);
  const host = onHost(space);
  const filtered = Boolean(harness || owner === "mine" || needle);
  const actions = useJobActions();
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkDelete, setBulkDelete] = useState(false);
  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const stopSelecting = () => {
    setSelecting(false);
    setPicked(new Set());
  };
  const bulk = useMutation<void, Error, "archive" | "delete">({
    mutationFn: async (kind) => {
      // Oldest first, so a parent goes before its sub-agents: they are archived along with it, and its Restore
      // brings them back (jobs.md section 5).
      const targets = shown
        .filter((j) => picked.has(j.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      if (kind === "archive") await actions.archiveMany(targets, archived);
      else for (const j of targets) await actions.remove(j);
    },
    onSuccess: (_, kind) => {
      toast({
        title: `${kind === "archive" ? (archived ? "Restored" : "Archived") : "Deleted"} ${picked.size} job${picked.size === 1 ? "" : "s"}`,
        tone: "success",
      });
      setBulkDelete(false);
      stopSelecting();
    },
    onError: (e) => toast({ title: "Some jobs weren't changed", body: e.message, tone: "error" }),
  });
  const runBulk = (kind: "archive" | "delete") => bulk.mutateAsync(kind).catch(() => {});

  return (
    <>
      {host ? <HostBanner space={space} /> : null}
      <Page
        title="All jobs"
        actions={
          <>
            {items.length > 0 && !selecting && (can("jobs.archive") || can("jobs.delete")) ? (
              <Button onClick={() => setSelecting(true)}>Select</Button>
            ) : null}
            {can("jobs.start") ? (
              <Link to={`/spaces/${space.id}/jobs/new`} className={buttonLinkClass("primary")}>
                New job
              </Link>
            ) : null}
          </>
        }
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <div className="relative min-w-48 flex-1 sm:max-w-72 sm:flex-none">
            <MagnifyingGlassIcon
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-subtle"
            />
            <input
              type="search"
              aria-label="Search jobs by title"
              placeholder="Search by title"
              className={`${field} !h-8 !pl-9 coarse:!h-11`}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <RadioGroup
            variant="segmented"
            label="Owner"
            value={owner}
            onValueChange={setOwner}
            options={OWNERS}
          />
          <Select
            size="sm"
            label="Harness"
            className="!w-auto min-w-36"
            value={harness}
            onValueChange={setHarness}
            options={[
              { value: "", label: "All harnesses" },
              ...harnesses.map((h) => ({ value: h, label: h })),
            ]}
          />
          <Check label="Archived" checked={archived} onCheckedChange={setArchived} />
          <Check label="Earlier runs" checked={earlierRuns} onCheckedChange={setEarlierRuns} />
        </div>

        {jobs.isPending ? (
          <JobRowsSkeleton />
        ) : jobs.isError ? (
          <ErrorBlock error={jobs.error} onRetry={() => void jobs.refetch()} />
        ) : shown.length === 0 ? (
          <EmptyState
            title={filtered ? "No job matches" : `No jobs in ${space.name} yet`}
            action={
              filtered ? (
                <button
                  type="button"
                  className={buttonLinkClass("neutral", "sm")}
                  onClick={() => {
                    setOwner("all");
                    setHarness("");
                    setQuery("");
                  }}
                >
                  Clear filters
                </button>
              ) : can("jobs.start") ? (
                <Link to={`/spaces/${space.id}/jobs/new`} className={buttonLinkClass("primary", "sm")}>
                  New job
                </Link>
              ) : undefined
            }
          />
        ) : (
          <>
            {selecting ? (
              <div
                className="flex flex-wrap items-center gap-2 rounded-md bg-well px-3 py-2 text-ui"
                role="toolbar"
                aria-label="Selected jobs"
              >
                <span className="min-w-0 flex-1 text-ink-muted">
                  {picked.size === 0 ? "Pick jobs to archive or delete." : `${picked.size} selected`}
                </span>
                {can("jobs.archive") ? (
                  <Button
                    size="sm"
                    variant="neutral"
                    disabled={picked.size === 0 || bulk.isPending}
                    onClick={() => void runBulk("archive")}
                  >
                    {archived ? "Restore" : "Archive"}
                  </Button>
                ) : null}
                {can("jobs.delete") ? (
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={picked.size === 0 || bulk.isPending}
                    onClick={() => setBulkDelete(true)}
                  >
                    Delete
                  </Button>
                ) : null}
                <Button size="sm" variant="ghost" onClick={stopSelecting}>
                  Done
                </Button>
              </div>
            ) : null}
            <ul className="flex flex-col">
              {shown.map((job) => (
                <JobRow
                  key={job.id}
                  job={job}
                  space={space}
                  host={host}
                  ownerName={ownerName(job.ownerId)}
                  waiting={waitingFor(job, viewer, names.get(job.ownerId))}
                  pinned={isPinned(job.id)}
                  selecting={selecting}
                  checked={picked.has(job.id)}
                  onToggle={() => toggle(job.id)}
                  onSelectMode={() => {
                    setSelecting(true);
                    toggle(job.id);
                  }}
                  onPin={() => setPinned(job.id, !isPinned(job.id))}
                  actions={actions}
                  can={can}
                />
              ))}
            </ul>
            {jobs.more.hasNext ? (
              <div ref={loadAtEnd} className="flex justify-center py-3">
                <Button variant="neutral" disabled={jobs.more.fetching} onClick={jobs.more.fetchNext}>
                  {jobs.more.fetching ? "Loading" : "Show more"}
                </Button>
              </div>
            ) : null}
          </>
        )}
        <ConfirmDialog
          open={bulkDelete}
          onOpenChange={setBulkDelete}
          title={`Delete ${picked.size} job${picked.size === 1 ? "" : "s"}?`}
          confirmLabel="Delete"
          danger
          pending={bulk.isPending}
          onConfirm={() => void runBulk("delete")}
        >
          <p>Their events, outputs and attachments are removed. This can't be undone.</p>
        </ConfirmDialog>
      </Page>
    </>
  );
}

type Can = ReturnType<typeof useCan>;

/** One row of the list: a link, plus select mode, a pin, and the right-click and long-press menu. */
function JobRow({
  job,
  space,
  host,
  ownerName,
  waiting,
  pinned,
  selecting,
  checked,
  onToggle,
  onSelectMode,
  onPin,
  actions,
  can,
}: {
  job: Job;
  space: Space;
  host: boolean;
  ownerName: string;
  /** Who it waits for when that isn't you (`waitingFor`). */
  waiting: string | undefined;
  pinned: boolean;
  selecting: boolean;
  checked: boolean;
  onToggle: () => void;
  onSelectMode: () => void;
  onPin: () => void;
  actions: JobActions;
  can: Can;
}) {
  const navigate = useNavigate();
  const look = statusLook(job, waiting);
  const readout = `${job.harness}${job.model ? ` ${job.model}` : ""}`;
  const path = `/spaces/${space.id}/jobs/${job.id}`;
  const base = usePublicAddress().url;
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(job.title);
  const [deleting, setDeleting] = useState(false);
  const fail = (what: string) => (e: unknown) =>
    toast({ title: `Couldn't ${what}`, body: e instanceof Error ? e.message : String(e), tone: "error" });
  const row = useRowMenu(`${job.title} actions`, () => [
    {
      kind: "action",
      id: "open",
      label: "Open job",
      icon: ArrowTopRightOnSquareIcon,
      onSelect: () => navigate(path),
    },
    inDesktopShell() && {
      kind: "action",
      id: "window",
      label: "Open in new window",
      icon: WindowIcon,
      onSelect: () => void openInNewWindow(path).catch(fail("open a new window")),
    },
    // An archived job is never pinned (jobs.md section 3, "Pins").
    !job.archivedAt && {
      kind: "action",
      id: "pin",
      label: pinned ? "Unpin" : "Pin to top",
      icon: MapPinIcon,
      onSelect: onPin,
    },
    { kind: "separator" },
    can("jobs.rename") && {
      kind: "action",
      id: "rename",
      label: "Rename",
      icon: PencilIcon,
      onSelect: () => {
        setTitle(job.title);
        setRenaming(true);
      },
    },
    can("jobs.archive") && {
      kind: "action",
      id: "archive",
      label: job.archivedAt ? "Restore" : "Archive",
      icon: ArchiveBoxIcon,
      onSelect: () => void actions.archive(job, !job.archivedAt).catch(fail("change the job")),
    },
    (can("jobs.archive") || can("jobs.delete")) && {
      kind: "action",
      id: "select",
      label: "Select several",
      icon: CheckCircleIcon,
      onSelect: onSelectMode,
    },
    { kind: "separator" },
    {
      kind: "action",
      id: "copy-link",
      label: "Copy link",
      icon: LinkIcon,
      onSelect: () => void copyText(`${base}${path}`, "Link"),
    },
    {
      kind: "action",
      id: "copy-id",
      label: "Copy job ID",
      icon: ClipboardDocumentIcon,
      onSelect: () => void copyText(job.id, "Job ID"),
    },
    can("jobs.delete") && { kind: "separator" },
    can("jobs.delete") && {
      kind: "action",
      id: "delete",
      label: "Delete",
      icon: TrashIcon,
      tone: "danger",
      onSelect: () => setDeleting(true),
    },
  ]);

  return (
    <li {...row.props}>
      <Link
        to={path}
        aria-pressed={selecting ? checked : undefined}
        onClick={(e) => {
          if (!selecting) return;
          e.preventDefault();
          onToggle();
        }}
        className={`flex min-h-12 items-center gap-3 rounded-sm px-3 py-1.5 hover:bg-wash coarse:min-h-14 ${checked ? "bg-wash" : ""}`}
      >
        {selecting ? (
          <span
            aria-hidden="true"
            className={`flex size-5 shrink-0 items-center justify-center rounded-xs ${checked ? "bg-primary text-primary-content" : "bg-well"}`}
          >
            {checked ? <CheckIcon className="size-4" /> : null}
          </span>
        ) : null}
        <StatusDot look={look} />
        <span
          className={`w-24 shrink-0 text-ui max-sm:hidden ${look.rank === 0 ? "font-semibold text-warning-ink" : "text-ink-muted"}`}
        >
          {look.word}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui font-medium text-ink" title={job.title}>
            {pinned ? (
              <MapPinIcon aria-label="Pinned" className="mr-1 inline size-3.5 align-[-1px] text-splash-ink" />
            ) : null}
            {job.title}
          </span>
          <span className="block truncate text-micro text-ink-subtle">
            <span className="sm:hidden">
              <span className={look.rank === 0 ? "font-semibold text-warning-ink" : ""}>{look.word}</span>
              {`, ${ownerName}, `}
            </span>
            <span className="font-mono">{readout}</span>
            {job.archivedAt ? ", archived" : ""}
          </span>
        </span>
        <span className="w-28 shrink-0 truncate text-micro text-ink-muted max-sm:hidden">{ownerName}</span>
        {host ? <HostMarker nodeName={space.homeNodeName} /> : null}
        <Time iso={job.updatedAt} className="w-24 shrink-0 text-right" />
      </Link>
      {row.menu}
      <FormDialog open={renaming} onOpenChange={setRenaming} title="Rename job">
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            const next = title.trim();
            if (!next) return;
            void actions.rename(job, next).then(() => setRenaming(false), fail("rename the job"));
          }}
        >
          <input
            aria-label="Job title"
            className={field}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setRenaming(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!title.trim()}>
              Rename
            </Button>
          </div>
        </form>
      </FormDialog>
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete "${job.title}"?`}
        confirmLabel="Delete"
        danger
        onConfirm={() => void actions.remove(job).then(() => setDeleting(false), fail("delete the job"))}
      >
        <p>Its events, outputs and attachments are removed. This can't be undone.</p>
      </ConfirmDialog>
    </li>
  );
}
