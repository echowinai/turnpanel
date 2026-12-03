import { AUDIT_CATEGORIES } from "@turnpanel/api";
import { useMemo, useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation, useToolPages } from "../api/hooks";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Button, field } from "../design/button";
import { pluralise } from "../design/format";
import {
  Callout,
  EmptyState,
  ErrorBlock,
  FormDialog,
  Labeled,
  Outcome,
  Page,
  RadioGroup,
  RowsSkeleton,
  Select,
} from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";

type Verify = ToolOutput<"audit.verify">;
type Event = ToolOutput<"audit.query">["items"][number];

/** What Verify found, in words: the whole chain checks out, or the first break and where it is. */
export function verifySummary(r: Verify): { ok: boolean; title: string; detail: string } {
  if (r.ok) {
    return {
      ok: true,
      title: "The log is intact",
      detail: `All ${pluralise(r.events, "event")} and ${pluralise(r.seals, "seal")} check out. No entry has been changed or removed.`,
    };
  }
  const b = r.firstBreak;
  return {
    ok: false,
    title: "The log doesn't check out",
    detail: b
      ? `The first break is at event ${b.seq} on node ${b.node}: ${b.problem}. Entries after it can't be trusted until it is explained. Checked ${pluralise(r.events, "event")} and ${pluralise(r.seals, "seal")}.`
      : `Checked ${pluralise(r.events, "event")} and ${pluralise(r.seals, "seal")} and found a problem, but it couldn't say where.`,
  };
}

const OUTCOME = {
  success: { word: "Succeeded", dot: "ok" },
  failure: { word: "Failed", dot: "failed" },
  denied: { word: "Denied", dot: "attention" },
} as const;

/** "job.started" as "Job started": the audit action in words, with the exact name kept in the details. */
export const actionWords = (action: string): string => {
  const text = action.replace(/[._]/g, " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const GRID = "sm:grid-cols-[6rem_minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)_6.5rem]";

function Row({ e, names }: { e: Event; names: ReadonlyMap<string, string> }) {
  const [open, setOpen] = useState(false);
  const personId = e.actor.person ?? (e.actor.type === "person" ? e.actor.id : undefined);
  const who =
    (personId ? names.get(personId) : undefined) ??
    `${e.actor.type === "person" ? "" : `${e.actor.type} `}${e.actor.person ?? e.actor.id}`;
  const target = e.target?.name ?? e.target?.id ?? "";
  const result = OUTCOME[e.outcome];
  return (
    <li className="rounded-sm hover:bg-wash">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`grid min-h-12 w-full items-center gap-x-3 gap-y-0.5 px-3 py-2 text-left max-sm:grid-cols-[minmax(0,1fr)_auto] ${GRID}`}
      >
        <Time iso={e.time} className="max-sm:order-4 max-sm:col-span-2" />
        <span className="truncate text-ui max-sm:hidden" title={who}>
          {who}
        </span>
        <span className="truncate text-ui font-medium max-sm:order-1" title={e.action}>
          {actionWords(e.action)}
        </span>
        <span className="truncate text-ui text-ink-muted max-sm:hidden" title={target}>
          {target || "-"}
        </span>
        <span className="truncate text-micro text-ink-subtle sm:hidden max-sm:order-3 max-sm:col-span-2">
          {who}
          {target ? ` · ${target}` : ""}
        </span>
        <span className="flex items-center gap-2 text-ui max-sm:order-2">
          <StatusDot look={result.dot} small />
          {result.word}
        </span>
      </button>
      {open ? (
        <dl className="grid gap-3 px-3 pb-3 text-micro sm:grid-cols-2">
          <div>
            <dt className="text-ink-subtle">Who</dt>
            <dd className="text-ui">{who}</dd>
          </div>
          <div>
            <dt className="text-ink-subtle">Action</dt>
            <dd className="font-mono">{e.action}</dd>
          </div>
          {e.reason ? (
            <div className="sm:col-span-2">
              <dt className="text-ink-subtle">Reason</dt>
              <dd className="text-ui">{e.reason}</dd>
            </div>
          ) : null}
          <div>
            <dt className="text-ink-subtle">Event</dt>
            <dd className="font-mono">
              {e.id}, number {e.seq} on {e.node}
            </dd>
          </div>
          <div>
            <dt className="text-ink-subtle">Category</dt>
            <dd className="font-mono">{e.category}</dd>
          </div>
          {e.actor.ip || e.actor.via ? (
            <div>
              <dt className="text-ink-subtle">Came from</dt>
              <dd className="font-mono">{[e.actor.via, e.actor.ip].filter(Boolean).join(", ")}</dd>
            </div>
          ) : null}
          <div className="sm:col-span-2">
            <dt className="text-ink-subtle">Links to the event before it</dt>
            <dd className="break-all font-mono">previous {e.prevHash}</dd>
            <dd className="break-all font-mono">this one {e.hash}</dd>
          </div>
          {e.details ? (
            <div className="sm:col-span-2">
              <dt className="text-ink-subtle">Details</dt>
              <dd className="whitespace-pre-wrap break-all rounded-sm bg-well p-3 font-mono">
                {JSON.stringify(e.details, null, 2)}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </li>
  );
}

const FORMATS = [
  { value: "jsonl", label: "TurnPanel JSONL", hint: "With seals, so it can be verified elsewhere" },
  { value: "ocsf", label: "OCSF", hint: "For a security tool" },
  { value: "csv", label: "CSV", hint: "For a spreadsheet" },
] as const;

const OUTCOME_OPTIONS = [
  { value: "", label: "All results" },
  { value: "success", label: "Succeeded" },
  { value: "failure", label: "Failed" },
  { value: "denied", label: "Denied" },
] as const;

/** The audit log (audit.md section 9) for owners, admins and auditors: filter, read, export and verify. */
export function AuditPage() {
  const can = useCan();
  const [category, setCategory] = useState("");
  const [outcome, setOutcome] = useState<"" | "success" | "failure" | "denied">("");
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [exporting, setExporting] = useState(false);
  const filter: Omit<ToolInput<"audit.query">, "cursor"> = {
    limit: 50,
    ...(category ? { category } : {}),
    ...(outcome ? { outcome } : {}),
    ...(action.trim() ? { action: action.trim() } : {}),
    ...(from ? { from: new Date(from).toISOString() } : {}),
    ...(to ? { to: new Date(`${to}T23:59:59`).toISOString() } : {}),
  };
  const filtered = Object.keys(filter).length > 1;
  const pages = useToolPages("audit.query", filter, { enabled: can("audit.query") });
  // Names for the ids in the log, where the person may read the directory; otherwise the id stays.
  const directory = useTool("people.list", {}, { enabled: can("people.list") });
  const names = useMemo(
    () => new Map((directory.data?.items ?? []).map((p) => [p.id, p.name || p.email || "You"])),
    [directory.data],
  );
  const verify = useToolMutation("audit.verify");
  const exportLog = useToolMutation("audit.export");
  const [format, setFormat] = useState<"jsonl" | "ocsf" | "csv">("jsonl");
  const items = pages.data?.pages.flatMap((p) => p.items) ?? [];

  if (!can("audit.query"))
    return (
      <Page title="Audit">
        <Callout tone="info">The audit log is for the owner, admins and auditors.</Callout>
      </Page>
    );

  const download = () => {
    const { limit: _limit, ...rest } = filter;
    exportLog.mutate(
      { ...rest, format },
      {
        onSuccess: (r) => {
          const url = URL.createObjectURL(new Blob([r.body], { type: r.contentType }));
          const a = document.createElement("a");
          a.href = url;
          a.download = `turnpanel-audit.${format === "jsonl" ? "jsonl" : format === "csv" ? "csv" : "json"}`;
          a.click();
          URL.revokeObjectURL(url);
        },
      },
    );
  };
  const v = verify.data ? verifySummary(verify.data) : null;

  return (
    <Page
      title="Audit"
      description="Every call and sign-in, allowed or denied."
      actions={
        <>
          <Button variant="neutral" disabled={verify.isPending} onClick={() => verify.mutate({})}>
            {verify.isPending ? "Checking" : "Verify the log"}
          </Button>
          <Button variant="neutral" onClick={() => setExporting(true)}>
            Export
          </Button>
        </>
      }
    >
      {v ? (
        <Callout tone={v.ok ? "success" : "danger"} role={v.ok ? "status" : "alert"} title={v.title}>
          {v.detail}
        </Callout>
      ) : null}
      {verify.error ? <Outcome error={verify.error} /> : null}

      <form
        aria-label="Filters"
        className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_1fr_1.4fr_auto_auto]"
        onSubmit={(e) => e.preventDefault()}
      >
        <Labeled label="Category">
          <Select
            label="Category"
            value={category}
            onValueChange={setCategory}
            options={[{ value: "", label: "All" }, ...AUDIT_CATEGORIES.map((c) => ({ value: c, label: c }))]}
          />
        </Labeled>
        <Labeled label="Result">
          <Select label="Result" value={outcome} onValueChange={setOutcome} options={OUTCOME_OPTIONS} />
        </Labeled>
        <div className="col-span-2 lg:col-span-1">
          <Labeled label="Action">
            <input
              className={field}
              value={action}
              onChange={(e) => setAction(e.target.value)}
              placeholder="job.started"
            />
          </Labeled>
        </div>
        <Labeled label="From">
          <input
            className={`${field} font-mono`}
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </Labeled>
        <Labeled label="To">
          <input
            className={`${field} font-mono`}
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </Labeled>
      </form>

      {pages.isPending ? (
        <RowsSkeleton label="Loading the audit log" rows={8} />
      ) : pages.isError ? (
        <ErrorBlock error={pages.error} onRetry={() => void pages.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState title={filtered ? "No events match" : "Nothing has been recorded yet"}>
          {filtered ? "Widen the dates or clear a filter." : "Events appear here as people and jobs act."}
        </EmptyState>
      ) : (
        <div className="flex flex-col">
          <div
            aria-hidden="true"
            className={`grid gap-x-3 px-3 pb-1 text-micro font-semibold text-ink-subtle max-sm:hidden ${GRID}`}
          >
            <span>Time</span>
            <span>Who</span>
            <span>Action</span>
            <span>Target</span>
            <span>Result</span>
          </div>
          <ul aria-label="Audit events" className="flex flex-col">
            {items.map((e) => (
              <Row key={e.id} e={e} names={names} />
            ))}
          </ul>
        </div>
      )}
      {pages.hasNextPage ? (
        <Button
          variant="neutral"
          className="self-start"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {pages.isFetchingNextPage ? "Loading" : "Show older"}
        </Button>
      ) : null}

      <FormDialog
        open={exporting}
        onOpenChange={(o) => {
          setExporting(o);
          if (!o) exportLog.reset();
        }}
        title="Export the log"
      >
        <p className="-mt-2 text-ui text-ink-muted">
          {filtered ? "Exports the events that match the filters." : "Exports every event."}
        </p>
        <RadioGroup label="Format" value={format} onValueChange={setFormat} options={FORMATS} />
        <Outcome
          error={exportLog.error}
          done={exportLog.data ? `Exported ${pluralise(exportLog.data.count, "event")}.` : undefined}
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setExporting(false)}>
            Close
          </Button>
          <Button variant="primary" disabled={exportLog.isPending} onClick={download}>
            {exportLog.isPending ? "Exporting" : "Export"}
          </Button>
        </div>
      </FormDialog>
    </Page>
  );
}
