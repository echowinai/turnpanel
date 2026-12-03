import { EllipsisHorizontalIcon, LockClosedIcon, PlusIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTool } from "../api/hooks";
import { Button, field, IconButton } from "../design/button";
import { formatBytes, formatWhen, pluralise } from "../design/format";
import {
  Callout,
  ConfirmDialog,
  EmptyState,
  FormDialog,
  Group,
  Labeled,
  Loaded,
  Meter,
  Outcome,
} from "../design/kit";
import { useRowMenu } from "../design/row-menu";
import { type DotLook, StatusDot } from "../design/status-dot";
import { Time } from "../design/time";
import { refreshBackups, useBackups, useBackupsMutation } from "./api";
import { isActive, progressWords, retentionWords, scheduleWords, scopeWords } from "./format";
import { PlanDialog } from "./Plan";
import { CheckList, RecoveryKeyStep, TargetDialog } from "./TargetForm";
import type { BackupHealth, BackupRun, BackupTarget, TargetCheck } from "./types";

/** How often a run going on is read again. */
const POLL_MS = 2000;

const HEALTH: Record<BackupHealth, { dot: DotLook; word: string }> = {
  pass: { dot: "ok", word: "Backed up" },
  warn: { dot: "attention", word: "Behind" },
  critical: { dot: "failed", word: "Not backing up" },
  info: { dot: "off", word: "No backup yet" },
};

/** The targets with their state and actions, and "Add a place to back up to" (section 8). Organization admins. */
export function TargetsGroup() {
  const targets = useBackups("backups.targets.list", {});
  // Runs are read again while one is going, so its progress moves and its end shows.
  const runs = useBackups(
    "backups.runs.list",
    {},
    { refetchInterval: (d) => (d?.items.some(isActive) ? POLL_MS : false) },
  );
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
  const running = (id: string) => runs.data?.items.find((r) => r.targetId === id && isActive(r)) ?? null;
  // A run that just ended changes the target's state and the restore points.
  const activeIds = (runs.data?.items ?? [])
    .filter(isActive)
    .map((r) => r.id)
    .join(",");
  const wasActive = useRef(activeIds);
  useEffect(() => {
    if (wasActive.current && wasActive.current !== activeIds) refreshBackups(client);
    wasActive.current = activeIds;
  }, [activeIds, client]);
  return (
    <Group
      title="Places to back up to"
      note="Encrypted, incremental backups of every space to S3-compatible storage."
      actions={
        targets.data && targets.data.items.length > 0 ? (
          <Button variant="primary" size="sm" onClick={() => setAdding(true)}>
            <PlusIcon aria-hidden="true" className="size-4" />
            Add a place to back up to
          </Button>
        ) : undefined
      }
    >
      <Loaded
        query={targets}
        label="Loading places to back up to"
        rows={2}
        isEmpty={(d) => d.items.length === 0}
        empty={
          <EmptyState
            title="Nothing is backed up yet"
            action={
              <Button variant="primary" onClick={() => setAdding(true)}>
                Add a place to back up to
              </Button>
            }
          >
            Add a bucket on AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO or any S3-compatible store, and
            TurnPanel backs up every space to it every night, encrypted.
          </EmptyState>
        }
      >
        {(d) => (
          <ul className="flex flex-col gap-3">
            {d.items.map((t) => (
              <TargetCard key={t.id} target={t} run={running(t.id)} />
            ))}
          </ul>
        )}
      </Loaded>
      <TargetDialog open={adding} onOpenChange={setAdding} />
    </Group>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-micro text-ink-subtle">{label}</dt>
      <dd className="m-0 truncate font-mono text-ui text-ink">{children}</dd>
    </div>
  );
}

function TargetCard({ target, run }: { target: BackupTarget; run: BackupRun | null }) {
  const client = useQueryClient();
  const managed = target.kind === "managed";
  // A locked target (every managed one) can't be edited or removed here.
  const locked = target.locked;
  const health = HEALTH[target.state.health];
  const plan = useBackups("backups.plan.get", { targetId: target.id });
  const spaces = useTool("spaces.list", {});
  const names = new Map((spaces.data?.items ?? []).map((s) => [s.id, s.name]));
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [planning, setPlanning] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [checks, setChecks] = useState<TargetCheck[] | null>(null);
  const start = useBackupsMutation("backups.run", { onSuccess: () => refreshBackups(client) });
  const cancel = useBackupsMutation("backups.runs.cancel", { onSuccess: () => refreshBackups(client) });
  const test = useBackupsMutation("backups.targets.test", {
    onSuccess: (r) => {
      setChecks(r.checks);
      refreshBackups(client);
    },
  });
  const menu = useRowMenu(`${target.name} actions`, () => [
    {
      kind: "action",
      id: "check",
      label: "Check the connection",
      onSelect: () => test.mutate({ targetId: target.id }),
    },
    ...(locked
      ? []
      : [
          { kind: "action" as const, id: "edit", label: "Edit", onSelect: () => setEditing(true) },
          {
            kind: "action" as const,
            id: "key",
            label: target.hasRecoveryKey ? "Make a new recovery key" : "Make a recovery key",
            onSelect: () => setReplacing(true),
          },
          { kind: "separator" as const },
          {
            kind: "action" as const,
            id: "remove",
            label: "Remove",
            tone: "danger" as const,
            onSelect: () => setRemoving(true),
          },
        ]),
  ]);
  const where = `${target.bucket}${target.prefix ? `/${target.prefix}` : ""}`;
  const planEditable = plan.data ? !plan.data.managed : false;
  return (
    <li {...menu.props} aria-label={target.name} className="flex flex-col gap-4 rounded-md bg-well px-4 py-4">
      <div className="flex flex-wrap items-start gap-3">
        <span className="mt-1.5">
          <StatusDot look={run ? "running" : health.dot} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-body font-semibold text-ink">{target.name}</h3>
            <span className="text-micro text-ink-muted">{run ? "Backing up now" : health.word}</span>
            {managed ? (
              <span className="inline-flex items-center gap-1 text-micro text-ink-muted">
                <LockClosedIcon aria-hidden="true" className="size-3.5" />
                Managed
              </span>
            ) : null}
          </div>
          <p className="truncate font-mono text-micro text-ink-subtle" title={`${target.endpoint} ${where}`}>
            {managed ? target.endpoint : `${target.endpoint.replace(/^https?:\/\//, "")} · ${where}`}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {run ? null : (
            <Button
              size="sm"
              variant="tonal"
              disabled={start.isPending}
              onClick={() => start.mutate({ targetId: target.id })}
            >
              {start.isPending ? "Starting" : "Back up now"}
            </Button>
          )}
          <IconButton
            label={`More for ${target.name}`}
            className="!size-8 coarse:!size-11"
            onClick={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              menu.openAt({ x: box.left, y: box.bottom });
            }}
          >
            <EllipsisHorizontalIcon aria-hidden="true" className="size-5" />
          </IconButton>
        </div>
      </div>

      {managed && target.note ? (
        <p className="flex items-start gap-2 text-ui text-ink-muted">
          <LockClosedIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span>
            {target.note}
            {locked ? " It can't be changed or removed here." : ""}
          </span>
        </p>
      ) : null}

      {run ? (
        <RunProgressBlock
          run={run}
          cancelling={cancel.isPending}
          onCancel={() => cancel.mutate({ runId: run.id })}
        />
      ) : (
        <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          <Fact label="Last good backup">
            {target.state.lastOkAt ? (
              <Time iso={target.state.lastOkAt} className="!text-ui !text-ink" />
            ) : (
              "none yet"
            )}
          </Fact>
          <Fact label="Next run">
            {target.state.nextRunAt ? formatWhen(target.state.nextRunAt) : "not scheduled"}
          </Fact>
          <Fact label="Space used">
            {target.state.bytesUsed === null ? "unknown" : formatBytes(target.state.bytesUsed)}
          </Fact>
          <Fact label="Restore points">{target.state.restorePoints}</Fact>
        </dl>
      )}
      <Outcome error={start.error ?? cancel.error ?? test.error} />

      {target.state.health === "warn" || target.state.health === "critical" ? (
        <Callout tone={target.state.health === "critical" ? "danger" : "warning"} role="status">
          {target.state.healthMessage ?? "The newest restore point is older than the plan expects."}
        </Callout>
      ) : null}
      {target.lastError ? (
        <Callout tone="danger" title="The last backup failed">
          {target.lastError}
        </Callout>
      ) : null}
      {target.state.unreadable.length > 0 ? (
        <Callout tone="info" title={`${pluralise(target.state.unreadable.length, "file")} couldn't be read`}>
          On this machine TurnPanel can't read files that belong to other users, so these are left out:{" "}
          <span className="font-mono">{target.state.unreadable.slice(0, 3).join(", ")}</span>
          {target.state.unreadable.length > 3 ? ` and ${target.state.unreadable.length - 3} more` : ""}.
        </Callout>
      ) : null}
      {checks ? <CheckList checks={checks} /> : null}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm bg-sheet px-3 py-2">
        <div className="flex min-w-0 flex-col">
          <span className="text-ui font-medium text-ink">Plan</span>
          {plan.isPending ? (
            <span className="skeleton mt-1 h-3 w-56" />
          ) : plan.data ? (
            <span className="truncate text-micro text-ink-subtle">
              {plan.data.enabled ? scheduleWords(plan.data.schedule) : "Off, only when you back up now"} ·{" "}
              {retentionWords(plan.data.retention)} · {scopeWords(plan.data.scope, names)}
            </span>
          ) : (
            <span className="text-micro text-error-ink">{plan.error?.message}</span>
          )}
        </div>
        {plan.data && planEditable ? (
          <Button size="sm" variant="ghost" onClick={() => setPlanning(true)}>
            Change plan
          </Button>
        ) : plan.data ? (
          <span className="text-micro text-ink-subtle">Managed by the machine's configuration</span>
        ) : null}
      </div>

      {menu.menu}
      {plan.data ? (
        <PlanDialog open={planning} onOpenChange={setPlanning} plan={plan.data} targetName={target.name} />
      ) : null}
      {locked ? null : (
        <>
          <TargetDialog open={editing} onOpenChange={setEditing} target={target} />
          <RemoveDialog open={removing} onOpenChange={setRemoving} target={target} />
          <ReplaceKeyDialog open={replacing} onOpenChange={setReplacing} target={target} />
        </>
      )}
    </li>
  );
}

/** "Running now" (section 8): what it is doing, files, bytes and the time left, and Cancel. */
export function RunProgressBlock({
  run,
  onCancel,
  cancelling,
}: {
  run: BackupRun;
  onCancel?: () => void;
  cancelling?: boolean;
}) {
  const p = run.progress;
  return (
    <section aria-label="Backup running" className="flex flex-col gap-2 rounded-sm bg-sheet px-3 py-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-ui font-medium text-ink">
          {run.state === "queued" ? "Waiting for the run before it" : (p?.phase ?? "Backing up")}
        </p>
        {onCancel ? (
          <Button size="sm" variant="ghost" disabled={cancelling} onClick={onCancel}>
            {cancelling ? "Cancelling" : "Cancel"}
          </Button>
        ) : null}
      </div>
      <Meter label="Backup progress" value={p?.percent ?? 0} max={100} warn={false} />
      {/* Reserved line: the figures change in place. */}
      <p className="min-h-5 font-mono text-micro text-ink-muted" aria-live="polite">
        {p ? progressWords(p) : ""}
      </p>
    </section>
  );
}

/** Remove, with the name typed (section 8). The repository stays in the bucket. */
function RemoveDialog({
  open,
  onOpenChange,
  target,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: BackupTarget;
}) {
  const client = useQueryClient();
  const [typed, setTyped] = useState("");
  const remove = useBackupsMutation("backups.targets.remove", {
    onSuccess: () => {
      refreshBackups(client);
      onOpenChange(false);
    },
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setTyped("");
      remove.reset();
    }
  };
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={close}
      title={`Remove ${target.name}?`}
      confirmLabel="Remove"
      danger
      pending={remove.isPending}
      confirmDisabled={typed.trim() !== target.name}
      error={remove.error}
      onConfirm={() => remove.mutate({ targetId: target.id, confirmName: typed.trim() })}
    >
      <p>
        TurnPanel stops backing up here and forgets its restore points. The backups stay in the bucket, and
        its recovery key still opens them.
      </p>
      <Labeled label={`Type ${target.name} to confirm`}>
        <input
          className={field}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
        />
      </Labeled>
    </ConfirmDialog>
  );
}

/** A new recovery key, shown once; the old one stops working. */
function ReplaceKeyDialog({
  open,
  onOpenChange,
  target,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: BackupTarget;
}) {
  const replace = useBackupsMutation("backups.recoveryKey.replace");
  const words = replace.data?.recoveryKey;
  const close = (o: boolean) => {
    if (!o && words) return;
    onOpenChange(o);
    if (!o) replace.reset();
  };
  if (words) {
    return (
      <FormDialog
        open={open}
        onOpenChange={close}
        onEscapeKeyDown={(e) => e.preventDefault()}
        title="Save your new recovery key"
      >
        <RecoveryKeyStep
          replaced
          words={words}
          about={{ name: target.name, where: `${target.endpoint}/${target.bucket}` }}
          onDone={() => {
            replace.reset();
            onOpenChange(false);
          }}
        />
      </FormDialog>
    );
  }
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={close}
      title="Make a new recovery key?"
      confirmLabel="Make a new key"
      pending={replace.isPending}
      error={replace.error}
      onConfirm={() => replace.mutate({ targetId: target.id })}
    >
      <p>
        You get 24 new words to save. The recovery key you have now stops opening {target.name}. Backups and
        restore points are not changed.
      </p>
    </ConfirmDialog>
  );
}
