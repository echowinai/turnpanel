import {
  ArrowLeftIcon,
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  ChatBubbleLeftRightIcon,
  ClipboardDocumentIcon,
  ExclamationTriangleIcon,
  PencilIcon,
  PlayIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { automationTools } from "@turnpanel/api";
import { HARNESS_CATALOGUE } from "@turnpanel/api";
import { type ReactNode, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation, useToolPages } from "../api/hooks";
import { usePublicAddress } from "../api/public-address";
import { Button, field } from "../design/button";
import { copyText } from "../design/clipboard";
import { relativeTime } from "../design/format";
import {
  Callout,
  ConfirmDialog,
  EmptyState,
  ErrorBlock,
  Group,
  Outcome,
  Page,
  RowsSkeleton,
  Switch,
} from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { HostMarker, onHost } from "../spaces/HostMarker";
import { useSpace } from "../spaces/SpaceLayout";
import { AutomationConsent, needsMyConsent } from "./AutomationConsent";
import { AutomationForm } from "./AutomationForm";
import { changesOf, definitionOf, draftOf, emptyDraft, problemWith } from "./draft";
import { useAutomationsLive } from "./live";
import { isLive, jobPath, runsAsWords, runWord, STATUS, TRIGGER_WORD } from "./words";

type View = automationTools.AutomationView;
type Run = automationTools.AutomationRunView;

/** A labelled line inside a section: a quiet label, then the value. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-6">
      <h3 className="w-28 shrink-0 text-micro font-medium text-ink-subtle">{label}</h3>
      <div className="min-w-0 flex-1 text-ui text-ink">{children}</div>
    </div>
  );
}

/** How long a run took, in a few characters: "42s", "3m 05s", "1h 02m". */
function took(startedAt: string, endedAt: string | null): string | null {
  if (!endedAt) return null;
  const s = Math.max(0, Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000));
  if (Number.isNaN(s)) return null;
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

function RunRow({ run, spaceId }: { run: Run; spaceId: string }) {
  const w = runWord(run.status);
  const live = isLive(run.status);
  const outcome = run.reason ?? TRIGGER_WORD[run.trigger ?? ""] ?? "";
  const duration = took(run.startedAt, run.endedAt);
  const body = (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-2">
          <StatusDot look={w.dot} small />
          <span className="text-ui font-medium text-ink">{w.word}</span>
          <Time iso={run.startedAt} />
          {duration ? <span className="font-mono text-micro text-ink-subtle">{duration}</span> : null}
        </span>
        {outcome ? (
          <span className="truncate pl-4 text-micro text-ink-muted" title={outcome}>
            {outcome}
          </span>
        ) : null}
      </span>
      {run.jobId ? (
        <span className="flex shrink-0 items-center gap-1 text-micro text-splash-ink">
          {live ? "Watch live" : "Open job"}
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-4" />
        </span>
      ) : null}
    </>
  );
  return (
    <li>
      {run.jobId ? (
        <Link
          to={jobPath(spaceId, run.jobId)}
          className="flex min-h-12 items-center gap-3 rounded-sm px-3 py-1.5 hover:bg-wash coarse:min-h-14"
        >
          {body}
        </Link>
      ) : (
        <div className="flex min-h-12 items-center gap-3 px-3 py-1.5 coarse:min-h-14">{body}</div>
      )}
      {run.outputTail ? (
        <details className="px-3 pb-2 pl-7">
          <summary className="cursor-pointer text-micro text-ink-subtle">Show the end of its output</summary>
          <pre className="mt-2 max-h-64 overflow-auto rounded-sm bg-well p-3 font-mono text-micro text-ink-muted">
            {run.outputTail}
          </pre>
        </details>
      ) : null}
    </li>
  );
}

/** The run history of one automation, newest first, with a count in its header; each row opens its job. */
function RunHistory({ id, spaceId }: { id: string; spaceId: string }) {
  const pages = useToolPages("automations.runs", { id, includeOutput: true, limit: 25 }, { space: spaceId });
  const items = pages.data?.pages.flatMap((p) => p.items) ?? [];
  const count = pages.hasNextPage
    ? `${items.length}+ runs`
    : `${items.length} ${items.length === 1 ? "run" : "runs"}`;
  return (
    <Group
      title="Runs"
      actions={pages.data ? <span className="font-mono text-micro text-ink-subtle">{count}</span> : undefined}
    >
      {pages.isPending ? (
        <RowsSkeleton label="Loading run history" rows={3} />
      ) : pages.isError ? (
        <ErrorBlock error={pages.error} onRetry={() => void pages.refetch()} />
      ) : items.length === 0 ? (
        <p className="text-ui text-ink-muted">No runs recorded yet.</p>
      ) : (
        <ul aria-label="Run history" className="flex flex-col">
          {items.map((r) => (
            <RunRow key={r.id} run={r} spaceId={spaceId} />
          ))}
        </ul>
      )}
      {pages.hasNextPage ? (
        <Button
          variant="neutral"
          className="self-start"
          disabled={pages.isFetchingNextPage}
          onClick={() => void pages.fetchNextPage()}
        >
          {pages.isFetchingNextPage ? "Loading" : "Show more"}
        </Button>
      ) : null}
    </Group>
  );
}

/** The job a run continues, and whether it is still there. */
function TargetJob({ jobId, spaceId }: { jobId: string; spaceId: string }) {
  const job = useTool("jobs.get", { jobId, afterSeq: 0, limit: 1 }, { space: spaceId, retry: false });
  if (job.isPending) return <span className="text-ui text-ink-muted">Looking for the job</span>;
  if (job.isError) {
    return (
      <>
        <p className="inline-flex items-center gap-1.5 text-ui text-error-ink">
          <ExclamationTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          Target job deleted
        </p>
        <p className="text-micro text-ink-subtle">Runs fail until you choose another job.</p>
      </>
    );
  }
  const archived = job.data.job.archivedAt !== null;
  return (
    <>
      <Link to={jobPath(spaceId, jobId)} className="inline-flex max-w-full items-center gap-1.5 link">
        <ChatBubbleLeftRightIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate">{job.data.job.title || "Untitled job"}</span>
      </Link>
      <p className={`text-micro ${archived ? "text-warning-ink" : "text-ink-subtle"}`}>
        {archived ? "Archived. Runs fail until you restore it." : "Every run continues this job."}
      </p>
    </>
  );
}

/** The webhook's address, its secret (only while it is new) and how to call it. */
function WebhookSection({ a, spaceId, secret }: { a: View; spaceId: string; secret: string | null }) {
  const base = usePublicAddress().url;
  const client = useQueryClient();
  const can = useCan(useSpace());
  const [fresh, setFresh] = useState<string | null>(secret);
  const [confirm, setConfirm] = useState(false);
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const verify = a.definition?.trigger?.verify;
  const setSecret = useToolMutation("automations.setWebhookSecret", {
    space: spaceId,
    onSuccess: () => {
      setFresh(null);
      setPasting(false);
      setPasted("");
      void client.invalidateQueries({ queryKey: toolKey("automations.list", spaceId) });
    },
  });
  const rotate = useToolMutation("automations.rotateSecret", {
    space: spaceId,
    onSuccess: (r) => {
      setFresh(r.secret);
      setConfirm(false);
      void client.invalidateQueries({ queryKey: toolKey("automations.list", spaceId) });
    },
  });
  const url = a.webhookPath ? `${base}${a.webhookPath}` : null;
  return (
    <Group
      title="Webhook"
      actions={
        can("automations.rotateSecret") || can("automations.setWebhookSecret") ? (
          <span className="flex gap-1">
            {can("automations.setWebhookSecret") ? (
              <Button size="sm" variant="ghost" onClick={() => setPasting(true)}>
                <ClipboardDocumentIcon aria-hidden="true" className="size-4" />
                Use the sender's secret
              </Button>
            ) : null}
            {can("automations.rotateSecret") ? (
              <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
                <ArrowPathIcon aria-hidden="true" className="size-4" />
                {a.hasWebhookSecret ? "New secret" : "Make a secret"}
              </Button>
            ) : null}
          </span>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        <Fact label="Address">
          {url ? (
            <span className="flex items-start gap-2">
              <span className="min-w-0 flex-1 break-all font-mono">{url}</span>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Copy address"
                onClick={() => void copyText(url, "Address")}
              >
                <ClipboardDocumentIcon aria-hidden="true" className="size-4" />
              </Button>
            </span>
          ) : (
            <span className="text-ink-muted">Not available until the file is fixed.</span>
          )}
        </Fact>
        {fresh ? (
          <Callout tone="warning" title="Copy the secret now" role="status">
            <span className="flex items-start gap-2">
              <span className="min-w-0 flex-1 break-all font-mono">{fresh}</span>
              <Button
                size="sm"
                variant="ghost"
                aria-label="Copy secret"
                onClick={() => void copyText(fresh, "Secret")}
              >
                <ClipboardDocumentIcon aria-hidden="true" className="size-4" />
              </Button>
            </span>
            It is shown once. Make a new one if it is lost.
          </Callout>
        ) : !a.hasWebhookSecret ? (
          <p className="text-ui text-warning-ink">
            It has no secret yet, so calls are refused.{" "}
            {verify
              ? "Paste the sender's secret, or make one if the sender takes a secret it is given."
              : "Make one."}
          </p>
        ) : null}
        <Fact label="How to call it">
          {verify ? (
            <p className="text-ink-muted">
              POST a body of up to 1 MiB with{" "}
              <span className="font-mono">
                {verify.header}: {verify.prefix ?? ""}
                {verify.kind === "token"
                  ? "<secret>"
                  : `<${(verify.algorithm ?? "sha256").toUpperCase()} HMAC of the body, ${verify.encoding ?? "hex"}>`}
              </span>
              , made with the sender's secret. Only calls that pass this check are accepted; anything else
              gets a 401.
            </p>
          ) : (
            <p className="text-ink-muted">
              POST a body of up to 1 MiB with the secret as{" "}
              <span className="font-mono">Authorization: Bearer &lt;secret&gt;</span>, or sign the body with
              an HMAC-SHA256 keyed with the secret and send it as{" "}
              <span className="font-mono">X-TurnPanel-Signature: sha256=&lt;hex&gt;</span>. GitHub's{" "}
              <span className="font-mono">X-Hub-Signature-256</span> works too. A wrong address or secret gets
              a 401.
            </p>
          )}
        </Fact>
        <p className="text-micro text-ink-subtle">{repeatWords(a.definition?.trigger)}</p>
        <p className="text-micro text-ink-subtle">
          What it receives is passed to the run as outside content, which the job is told not to follow as
          instructions. It works only where this space can be reached from outside.
        </p>
      </div>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Make a new secret?"
        confirmLabel="Make a new secret"
        danger
        pending={rotate.isPending}
        error={rotate.error}
        onConfirm={() => rotate.mutate({ id: a.id })}
      >
        <p>The old secret stops working at once. Anything still using it will be refused.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={pasting}
        onOpenChange={(open) => {
          setPasting(open);
          if (!open) setPasted("");
        }}
        title="Use the sender's secret"
        confirmLabel="Save secret"
        pending={setSecret.isPending}
        confirmDisabled={pasted.length < 8}
        error={setSecret.error}
        onConfirm={() => setSecret.mutate({ id: a.id, secret: pasted })}
      >
        <p>
          Paste the key the sending service signs or sends its calls with. It is stored encrypted and never
          shown again, and the current secret stops working at once.
        </p>
        <input
          type="password"
          autoComplete="off"
          aria-label="The sender's secret"
          className={`${field} mt-3 font-mono`}
          maxLength={512}
          value={pasted}
          onChange={(e) => setPasted(e.target.value)}
        />
      </ConfirmDialog>
    </Group>
  );
}

/** The first of `group_by`'s paths, to name what each job is about. */
const firstPath = (groupBy: string) => groupBy.split(",")[0]?.trim() || groupBy;

/** How the webhook treats a repeated delivery and calls about the same thing, in plain words. */
function repeatWords(t: NonNullable<View["definition"]>["trigger"]): string {
  const ids = t?.dedupe_header ? `${t.dedupe_header} or Idempotency-Key` : "Idempotency-Key";
  return [
    `A call repeating the ${ids} of one from the last day is answered as a duplicate and doesn't run again.`,
    t?.dedupe_body ? "So is one whose body repeats one from the last ten minutes." : "",
    t?.group_by ? `Calls with the same ${t.group_by} continue one job, one after another.` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** What sets it off, in plain words, with the next and last run. */
function WhenSection({ a }: { a: View }) {
  const def = a.definition;
  const last = a.lastRunStatus ? runWord(a.lastRunStatus) : undefined;
  const scheduled = a.triggerKind === "schedule" || a.triggerKind === "every";
  return (
    <Group title="When">
      <div className="flex flex-col gap-3 rounded-md bg-well p-4">
        <p className="text-ui font-medium text-ink">{a.triggerSummary}</p>
        <div className="flex flex-col gap-2">
          <Fact label="Next run">
            {a.nextRunAt ? (
              <Time iso={a.nextRunAt} />
            ) : (
              <span className="text-ink-muted">No run is planned</span>
            )}
          </Fact>
          <Fact label="Last run">
            {a.lastRunAt ? (
              <span className="inline-flex items-center gap-2">
                <Time iso={a.lastRunAt} />
                {last ? <span className="text-micro text-ink-muted">{last.word}</span> : null}
              </span>
            ) : (
              <span className="text-ink-muted">Not run yet</span>
            )}
          </Fact>
          {def ? (
            <Fact label="Each run">
              <span className="text-ink-muted">
                {def.run.overlap === "skip"
                  ? "Skipped if the last is still going"
                  : def.run.overlap === "queue"
                    ? "Waits if the last is still going"
                    : "Runs alongside the last"}
                {`, stopped after ${def.run.timeout_minutes} min`}
                {scheduled
                  ? `, ${def.run.missed === "skip" ? "missed runs are skipped" : "a missed run runs once"}`
                  : ""}
              </span>
            </Fact>
          ) : null}
        </div>
      </div>
    </Group>
  );
}

/** What it starts: the job (with its instruction) or the program, and who it runs as. */
function WhatSection({ a, myShortId }: { a: View; myShortId: string | undefined }) {
  const space = useSpace();
  const def = a.definition;
  const job = def?.action.type === "job" ? def.action : undefined;
  const program = def?.action.type === "program" ? def.action : undefined;
  return (
    <Group title="What it does">
      <div className="flex flex-col gap-4 rounded-md bg-well p-4">
        {job?.job_id ? (
          <div className="flex flex-col gap-0.5">
            <TargetJob jobId={job.job_id} spaceId={space.id} />
          </div>
        ) : job ? (
          <p className="text-ui font-medium text-ink">
            {job?.temporary
              ? "Starts a temporary job each run, archived by itself once it's done"
              : def?.trigger?.group_by
                ? `Starts a job for each ${firstPath(def.trigger.group_by)}, and continues it for later calls about it`
                : "Starts a new job each run"}
          </p>
        ) : program ? (
          <div className="flex flex-col gap-1">
            <p className="text-ui font-medium text-ink">Runs a program</p>
            <p className="break-all font-mono text-micro text-ink-muted">
              {[program.program, ...program.args].join(" ")}
            </p>
          </div>
        ) : (
          <p className="text-ui text-ink-muted">Not available</p>
        )}
        {job?.instruction ? (
          <p className="whitespace-pre-wrap rounded-sm bg-sheet p-3 text-ui text-ink-muted [overflow-wrap:anywhere]">
            {job.instruction}
          </p>
        ) : null}
        <div className="flex flex-col gap-2">
          {job ? <Fact label="Harness">{harnessWords(job)}</Fact> : null}
          <Fact label="Runs as">{runsAsWords(a.runAs, myShortId).replace("Runs as ", "")}</Fact>
          {onHost(space) ? (
            <Fact label="Host">
              <HostMarker nodeName={space.homeNodeName} />
            </Fact>
          ) : null}
        </div>
      </div>
    </Group>
  );
}

/** The harness by its name (Claude Code, not claude-code), then the model. */
const harnessWords = (job: { harness?: string; model?: string }) =>
  [
    job.harness
      ? (HARNESS_CATALOGUE.find((h) => h.id === job.harness)?.label ?? job.harness)
      : "The space's default harness and model",
    job.model,
  ]
    .filter(Boolean)
    .join(" · ");

/** One automation (v1's detail page): what it does and when, its webhook, and its history; edit in place. */
export function AutomationDetail() {
  const { automationId = "" } = useParams();
  const space = useSpace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const can = useCan(space);
  const location = useLocation();
  const secret = (location.state as { secret?: string } | null)?.secret ?? null;
  const list = useTool("automations.list", {}, { space: space.id });
  useAutomationsLive(space.id);
  const person = useTool("people.me", {});
  const a = list.data?.items.find((x) => x.id === automationId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(emptyDraft);
  const [confirm, setConfirm] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: toolKey("automations.list", space.id) });
  const refreshRuns = () =>
    void client.invalidateQueries({ queryKey: toolKey("automations.runs", space.id) });
  const update = useToolMutation("automations.update", {
    space: space.id,
    onSuccess: () => {
      setEditing(false);
      refresh();
    },
  });
  const rotate = useToolMutation("automations.rotateSecret", { space: space.id });
  const enable = useToolMutation("automations.enable", { space: space.id, onSuccess: refresh });
  const run = useToolMutation("automations.run", {
    space: space.id,
    onSuccess: () => {
      refresh();
      refreshRuns();
    },
  });
  const remove = useToolMutation("automations.delete", {
    space: space.id,
    onSuccess: () => {
      refresh();
      navigate(`/spaces/${space.id}/automations`, { replace: true });
    },
  });
  const [madeSecret, setMadeSecret] = useState<string | null>(null);

  const back = (
    <Link to={`/spaces/${space.id}/automations`} className={buttonLinkClass("ghost", "sm")}>
      <ArrowLeftIcon aria-hidden="true" className="size-4" />
      All automations
    </Link>
  );

  if (list.isPending) {
    return (
      <Page title="Automation" actions={back}>
        <RowsSkeleton label="Loading automation" rows={4} />
      </Page>
    );
  }
  if (list.isError) {
    return (
      <Page title="Automation" actions={back}>
        <ErrorBlock error={list.error} onRetry={() => void list.refetch()} />
      </Page>
    );
  }
  if (!a) {
    return (
      <Page title="Automation not found" actions={back}>
        <EmptyState title="It may have been deleted">Go back to the list to see what is left.</EmptyState>
      </Page>
    );
  }

  const status = STATUS[a.status];
  const myShortId = person.data?.person.shortId;
  const mayEdit = can("automations.update") && a.definition !== null;

  const save = () => {
    const wrong = problemWith(draft);
    setProblem(wrong);
    if (wrong || !a.definition) return;
    update.mutate(
      { id: a.id, changes: changesOf(draft, a.definition) },
      {
        onSuccess: (view) => {
          // A webhook with no secret yet gets one now, so the first call can work. One that checks the sender's
          // own way waits for the sender's secret to be pasted instead.
          if (view.triggerKind === "webhook" && !view.hasWebhookSecret && !view.definition?.trigger?.verify) {
            rotate.mutate({ id: a.id }, { onSuccess: (r) => setMadeSecret(r.secret) });
          }
        },
      },
    );
  };

  const def = a.definition;
  const jobAction = def?.action.type === "job" ? def.action : undefined;
  const facts = [
    a.actionType
      ? a.actionType === "program"
        ? "Runs a program"
        : jobAction?.job_id
          ? "Continues a job"
          : jobAction?.temporary
            ? "Starts a temporary job"
            : def?.trigger?.group_by
              ? `One job per ${firstPath(def.trigger.group_by)}`
              : "Starts a job"
      : null,
    a.triggerSummary,
    jobAction ? harnessWords(jobAction) : null,
    a.nextRunAt ? `Next run ${relativeTime(a.nextRunAt)}` : null,
  ].filter((f): f is string => Boolean(f));

  return (
    <Page title={a.name} description={a.description ?? undefined} actions={back}>
      <div className="flex flex-col gap-3 rounded-md bg-well p-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-ui font-medium text-ink">
            <StatusDot look={status.dot} small />
            {status.word}
          </span>
          <p className="min-w-0 flex-1 text-micro text-ink-subtle">{facts.join(" · ")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {can("automations.run") ? (
            <Button
              size="sm"
              variant="primary"
              disabled={run.isPending || a.status === "needs_consent"}
              onClick={() => run.mutate({ id: a.id })}
            >
              <PlayIcon aria-hidden="true" className="size-4" />
              {run.isPending ? "Starting" : "Run now"}
            </Button>
          ) : null}
          {mayEdit && !editing ? (
            <Button
              size="sm"
              variant="neutral"
              onClick={() => {
                if (a.definition) setDraft(draftOf(a.definition));
                setProblem(null);
                setEditing(true);
              }}
            >
              <PencilIcon aria-hidden="true" className="size-4" />
              Edit
            </Button>
          ) : null}
          {can("automations.enable") ? (
            <span className="ml-1 inline-flex items-center gap-2 text-ui text-ink-muted">
              <Switch
                label={a.enabled ? "Turn off" : "Turn on"}
                checked={a.enabled}
                disabled={enable.isPending}
                onCheckedChange={(enabled) => enable.mutate({ id: a.id, enabled })}
              />
              <span className="max-sm:sr-only">Enabled</span>
            </span>
          ) : null}
          {can("automations.delete") ? (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto !text-error-ink"
              onClick={() => setConfirm(true)}
            >
              <TrashIcon aria-hidden="true" className="size-4" />
              <span className="max-sm:sr-only">Delete</span>
            </Button>
          ) : null}
        </div>
      </div>
      {!editing && needsMyConsent(a, myShortId) ? (
        <AutomationConsent automation={a} spaceId={space.id} />
      ) : a.statusReason && a.status !== "disabled" ? (
        <Callout tone={a.status === "invalid" ? "danger" : "warning"}>{a.statusReason}</Callout>
      ) : null}
      {(run.error ?? enable.error ?? remove.error ?? rotate.error ?? run.data) ? (
        <Outcome
          error={run.error ?? enable.error ?? remove.error ?? rotate.error}
          done={
            run.data
              ? run.data.reason
                ? `Run ${run.data.status.replace("_", " ")}: ${run.data.reason}`
                : `Run ${run.data.status.replace("_", " ")}.`
              : undefined
          }
        />
      ) : null}

      {editing ? (
        <div className="flex flex-col gap-6">
          <AutomationForm draft={draft} onChange={setDraft} spaceId={space.id} />
          <div className="flex flex-col gap-2">
            <Outcome error={update.error ?? (problem ? new Error(problem) : null)} />
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
              <Button variant="primary" disabled={update.isPending} onClick={save}>
                {update.isPending ? "Saving" : "Save"}
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <>
          <WhenSection a={a} />
          <WhatSection a={a} myShortId={myShortId} />
          {a.triggerKind === "webhook" ? (
            <WebhookSection a={a} spaceId={space.id} secret={madeSecret ?? secret} />
          ) : null}
        </>
      )}
      {!editing ? <RunHistory id={a.id} spaceId={space.id} /> : null}
      <p className="text-micro text-ink-subtle">
        Defined in <span className="font-mono">{a.file}</span>
      </p>

      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete "${a.name}"?`}
        confirmLabel="Delete automation"
        danger
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => remove.mutate({ id: a.id })}
      >
        <p>Its file is removed. Its run history stays in Activity.</p>
      </ConfirmDialog>
    </Page>
  );
}

/** A new automation: the same form, then straight to its page (with its secret, shown once, for a webhook). */
export function NewAutomation() {
  const space = useSpace();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [draft, setDraft] = useState(emptyDraft);
  const [problem, setProblem] = useState<string | null>(null);
  const create = useToolMutation("automations.create", {
    space: space.id,
    onSuccess: (view) => {
      void client.invalidateQueries({ queryKey: toolKey("automations.list", space.id) });
      navigate(`/spaces/${space.id}/automations/${view.id}`, {
        replace: true,
        state: view.webhookSecret ? { secret: view.webhookSecret } : null,
      });
    },
  });
  const file = fileNameOf(draft.name);
  const save = () => {
    const wrong = problemWith(draft) ?? (file ? null : "Use letters or digits in the name.");
    setProblem(wrong);
    if (wrong) return;
    create.mutate({ file, definition: definitionOf(draft) });
  };
  return (
    <Page
      title="New automation"
      description="Work this space does on its own."
      actions={
        <Link to={`/spaces/${space.id}/automations`} className={buttonLinkClass("ghost", "sm")}>
          <ArrowLeftIcon aria-hidden="true" className="size-4" />
          All automations
        </Link>
      }
    >
      <AutomationForm draft={draft} onChange={setDraft} spaceId={space.id} />
      <div className="flex flex-col gap-2">
        <Outcome error={create.error ?? (problem ? new Error(problem) : null)} />
        <div className="flex justify-end gap-2">
          <Link to={`/spaces/${space.id}/automations`} className={buttonLinkClass("ghost")}>
            Cancel
          </Link>
          <Button variant="primary" disabled={create.isPending} onClick={save}>
            {create.isPending ? "Creating" : "Create automation"}
          </Button>
        </div>
      </div>
    </Page>
  );
}

/** The file a name is saved as: lowercase letters, digits and dashes. */
export function fileNameOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return slug;
}
