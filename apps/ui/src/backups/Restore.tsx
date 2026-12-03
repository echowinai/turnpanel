import { CheckCircleIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { Button, field } from "../design/button";
import { pluralise } from "../design/format";
import { Callout, Check, ConfirmDialog, FormDialog, Labeled, Meter, RadioGroup } from "../design/kit";
import { buttonLinkClass } from "../design/link-button";
import { refreshBackups, useBackups, useBackupsMutation } from "./api";
import { baseName, clock, dayLabel, progressWords, restoredName } from "./format";
import type { RestoreMode, RestorePoint, SnapshotSpace } from "./types";

const POLL_MS = 2000;

/** "12 Nov 2026 at 02:31", or "Today at 02:31". */
export const pointWhen = (at: string) => `${dayLabel(at)} at ${clock(at)}`;

/**
 * Restoring files or folders (section 7.2): what goes back where, and that nothing there now is overwritten, since
 * it is kept beside the restored item as "<name> (before restore)".
 */
export function RestoreFilesDialog({
  open,
  onOpenChange,
  point,
  space,
  paths,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  point: RestorePoint;
  space: Pick<SnapshotSpace, "id" | "name">;
  paths: readonly string[];
  onStarted: (restoreId: string) => void;
}) {
  const restore = useBackupsMutation("backups.restore.files", {
    onSuccess: (r) => {
      onOpenChange(false);
      onStarted(r.restoreId);
    },
  });
  const one = paths.length === 1 ? baseName(paths[0] as string) : null;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) restore.reset();
      }}
      title={one ? `Restore ${one}?` : `Restore ${pluralise(paths.length, "item")}?`}
      confirmLabel="Restore"
      pending={restore.isPending}
      error={restore.error}
      onConfirm={() => restore.mutate({ snapshotId: point.id, spaceId: space.id, paths: [...paths] })}
    >
      <ul className="flex max-h-32 flex-col gap-1 overflow-y-auto rounded-sm bg-well px-3 py-2 font-mono text-ui text-ink">
        {paths.map((p) => (
          <li key={p} className="truncate" title={p}>
            {p}
          </li>
        ))}
      </ul>
      <p>
        {one ? "It goes" : "Each goes"} back to where it was in {space.name}, as it was on{" "}
        {pointWhen(point.at)}.
      </p>
      <p>
        Nothing is overwritten: anything there now is kept beside it, named like{" "}
        <span className="font-mono text-ink">{one ?? "notes.md"} (before restore)</span>.
      </p>
    </ConfirmDialog>
  );
}

/**
 * "Restore this space" (section 7.3): as a new space (the default) or in place of this one, each said in one line,
 * then a confirmation that says what happens. Replacing is for organization admins.
 */
export function RestoreSpaceDialog({
  open,
  onOpenChange,
  point,
  space,
  canReplace,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  point: RestorePoint;
  space: Pick<SnapshotSpace, "id" | "name">;
  canReplace: boolean;
  onStarted: (restoreId: string) => void;
}) {
  const [mode, setMode] = useState<RestoreMode>("new");
  const [name, setName] = useState(() => restoredName(space.name, point.at));
  const [confirming, setConfirming] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const restore = useBackupsMutation("backups.restore.space", {
    onSuccess: (r) => {
      close(false);
      onStarted(r.restoreId);
    },
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setMode("new");
      setConfirming(false);
      setUnderstood(false);
      setName(restoredName(space.name, point.at));
      restore.reset();
    }
  };
  if (confirming) {
    return (
      <ConfirmDialog
        open={open}
        onOpenChange={close}
        title={mode === "new" ? "Restore as a new space?" : `Replace ${space.name}?`}
        confirmLabel={mode === "new" ? "Restore as a new space" : `Replace ${space.name}`}
        cancelLabel="Back"
        danger={mode === "replace"}
        pending={restore.isPending}
        confirmDisabled={mode === "replace" && !understood}
        error={restore.error}
        onConfirm={() =>
          restore.mutate({
            snapshotId: point.id,
            spaceId: space.id,
            mode,
            ...(mode === "new" && name.trim() ? { name: name.trim() } : {}),
          })
        }
      >
        {mode === "new" ? (
          <p>
            A new space,{" "}
            <span className="font-medium text-ink">{name.trim() || restoredName(space.name, point.at)}</span>,
            is made from {space.name} as it was on {pointWhen(point.at)}, with the same people, apps,
            automations and settings. {space.name} isn't touched.
          </p>
        ) : (
          <>
            <p>
              {space.name} is archived now, with everything in it as it is today, and kept for 7 days. Then
              this restore point's copy takes its place.
            </p>
            <Check
              label={`I understand ${space.name} as it is now is archived`}
              hint="Restore the archive from the space's Danger zone within 7 days to get it back."
              checked={understood}
              onCheckedChange={setUnderstood}
            />
          </>
        )}
        <p>Its jobs and automations stay paused until someone starts them.</p>
      </ConfirmDialog>
    );
  }
  return (
    <FormDialog open={open} onOpenChange={close} title={`Restore ${space.name}`}>
      <p className="text-body text-ink-muted">From the restore point of {pointWhen(point.at)}.</p>
      <RadioGroup
        label="How to restore it"
        value={mode}
        onValueChange={setMode}
        options={[
          {
            value: "new",
            label: "Restore as a new space",
            hint: `Makes a new space from this restore point. ${space.name} stays as it is.`,
          },
          {
            value: "replace",
            label: "Replace this space",
            hint: canReplace
              ? `Archives ${space.name} and puts this restore point's copy in its place.`
              : "Only an organization admin can replace a space.",
            disabled: !canReplace,
          },
        ]}
      />
      {mode === "new" ? (
        <Labeled label="Name of the new space">
          <input className={field} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </Labeled>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => close(false)}>
          Cancel
        </Button>
        <Button variant="primary" onClick={() => setConfirming(true)}>
          Continue
        </Button>
      </div>
    </FormDialog>
  );
}

/**
 * A restore under way (`backups.restore.status`, read every 2 seconds until it ends): what it is doing, files and
 * bytes, then what came back, with the "(before restore)" copies named, or the new space to open.
 */
export function RestoreProgress({ restoreId, onDismiss }: { restoreId: string; onDismiss: () => void }) {
  const client = useQueryClient();
  const status = useBackups(
    "backups.restore.status",
    { restoreId },
    { refetchInterval: (d) => (d && d.state !== "running" ? false : POLL_MS) },
  );
  const s = status.data;
  const finished = s?.state === "done" ? s.kind : null;
  const spaceId = s?.result?.spaceId;
  // A restored space stays paused (section 7.3) until this starts its jobs and automations.
  const resume = useBackupsMutation("backups.restore.resume");
  useEffect(() => {
    if (!finished) return;
    refreshBackups(client);
    if (finished === "space") void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
  }, [finished, client]);
  if (status.isError)
    return (
      <Callout tone="danger" role="alert" title="Can't read how the restore is going">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>{status.error.message}</span>
          <Button size="sm" variant="ghost" onClick={() => void status.refetch()}>
            Try again
          </Button>
        </div>
      </Callout>
    );
  if (!s || s.state === "running") {
    return (
      <section aria-label="Restore running" className="flex flex-col gap-2 rounded-md bg-well px-4 py-3">
        <p className="text-ui font-medium text-ink">{s?.phase ?? "Starting the restore"}</p>
        <Meter
          label="Restore progress"
          // Bytes when the restore counts them, else the items done of how many.
          value={s?.bytesTotal ? s.bytesDone : (s?.filesDone ?? 0)}
          max={s?.bytesTotal ?? s?.filesTotal ?? Math.max(1, s?.filesDone ?? 1)}
          warn={false}
        />
        <p className="min-h-5 font-mono text-micro text-ink-muted" aria-live="polite">
          {s ? progressWords(s) : ""}
        </p>
      </section>
    );
  }
  if (s.state === "failed") {
    return (
      <Callout tone="danger" role="alert" title="The restore didn't finish">
        <div className="flex flex-col gap-2">
          <span>{s.error ?? "Nothing was changed."}</span>
          <Button size="sm" variant="ghost" className="self-start" onClick={onDismiss}>
            Close
          </Button>
        </div>
      </Callout>
    );
  }
  const kept = s.result?.keptBeside ?? [];
  return (
    <section
      aria-label="Restore finished"
      aria-live="polite"
      className="flex flex-col gap-2 rounded-md bg-well px-4 py-3"
    >
      <p className="flex items-center gap-2 text-ui font-medium text-ink">
        <CheckCircleIcon aria-hidden="true" className="size-5 text-accent-deep" />
        {s.kind === "space" ? `${s.result?.spaceName ?? "The space"} is restored` : "Restored"}
      </p>
      {s.kind === "files" ? (
        <p className="text-ui text-ink-muted">
          {kept.length === 0
            ? "Everything went back where it was."
            : `Kept beside what came back: ${kept.join(", ")}.`}
        </p>
      ) : (
        <p className="text-ui text-ink-muted">
          {resume.isSuccess
            ? "Its jobs and automations are started."
            : "Its jobs and automations are paused until someone starts them."}
        </p>
      )}
      {resume.isError ? (
        <Callout tone="danger" role="alert" title="Can't start its jobs and automations">
          {resume.error.message}
        </Callout>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {s.kind === "space" && s.result?.spaceId ? (
          <Link to={`/spaces/${s.result.spaceId}`} className={buttonLinkClass("tonal", "sm")}>
            Open {s.result.spaceName ?? "the space"}
          </Link>
        ) : null}
        {s.kind === "space" && spaceId && !resume.isSuccess ? (
          <Button
            size="sm"
            variant="tonal"
            disabled={resume.isPending}
            onClick={() => resume.mutate({ spaceId })}
          >
            {resume.isPending ? "Starting" : "Start jobs and automations"}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onDismiss}>
          Close
        </Button>
      </div>
    </section>
  );
}
