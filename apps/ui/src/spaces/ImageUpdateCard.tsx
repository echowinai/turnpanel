import { ArrowTopRightOnSquareIcon, CheckCircleIcon, CubeIcon } from "@heroicons/react/24/outline";
import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { useCan } from "../api/capabilities";
import { useApi, useTool } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { pluralise } from "../design/format";
import { Chip, ConfirmDialog, Meter } from "../design/kit";
import { personKey, usePersisted } from "../shell/persist";
import { type ImageReminder, imageReminder, type Snoozes } from "./image-reminder";
import { restartWords, useRunningJobs, useVmLive } from "./vm";

/** An update of one space's base image started from the prompt, kept above the card so switching spaces keeps it. */
export type ImageRun =
  | { phase: "waiting"; space: Space; to: string }
  | { phase: "updating"; space: Space; to: string; startedAt: number }
  | { phase: "updated"; space: Space; to: string }
  | { phase: "rolledBack"; space: Space; to: string; back: string }
  | { phase: "failed"; space: Space; to: string; message: string };

/** The prompt's update: `space.image.update` (base-image.md section 5), its phase and its result. */
export function useImageRun() {
  const api = useApi();
  const client = useQueryClient();
  const [run, setRun] = useState<ImageRun | null>(null);
  const start = useCallback(
    async (space: Space, to: string) => {
      setRun({ phase: "updating", space, to, startedAt: Date.now() });
      try {
        const out = await api.callTool("space.image.update", { version: to }, { space: space.id });
        setRun(
          out.rolledBack
            ? { phase: "rolledBack", space, to, back: out.imageVersion }
            : { phase: "updated", space, to },
        );
      } catch (e) {
        setRun({
          phase: "failed",
          space,
          to,
          message: e instanceof Error ? e.message : "The update failed.",
        });
      }
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      void client.invalidateQueries({ queryKey: ["tool", "spaces.get"] });
    },
    [api, client],
  );
  return {
    run,
    start,
    whenJobsFinish: (space: Space, to: string) => setRun({ phase: "waiting", space, to }),
    clear: () => setRun(null),
  };
}
export type ImageRunControl = ReturnType<typeof useImageRun>;

/** "Later" per space, kept per person in this browser (`turnpanel.ui.<person>.imageSnooze`). */
function useSnoozes(personId: string | undefined) {
  return usePersisted<Snoozes>(personKey(personId ?? "anonymous", "imageSnooze"), {});
}

/** What this person is told about `space`'s base image now, re-worked when a put-off prompt is due back. */
export function useImageReminder(space: Space | undefined): {
  reminder: ImageReminder;
  later: () => void;
} {
  const me = useSession().data ?? undefined;
  const can = useCan(space);
  const [snoozes, setSnoozes] = useSnoozes(me?.id);
  const [now, setNow] = useState(() => Date.now());
  const reminder = space
    ? imageReminder(space, { mayUpdate: can("space.image.update"), snooze: snoozes[space.id], now })
    : ({ behind: false } as const);
  const due = reminder.behind ? reminder.snoozedUntil : null;
  useEffect(() => {
    if (due === null) return;
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, due - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [due]);
  const later = () => {
    if (!space || !reminder.behind) return;
    const at = Date.now();
    setNow(at);
    setSnoozes((prev) => ({ ...prev, [space.id]: { version: reminder.to, at } }));
  };
  return { reminder, later };
}

/** The card's frame: the same floating card, icon tile and type as the app's "Update available" card. */
function CardFrame({
  label,
  icon,
  title,
  detail,
  children,
  actions,
  onEscape,
}: {
  label: string;
  icon: ReactNode;
  title: ReactNode;
  detail: ReactNode;
  children?: ReactNode;
  actions: ReactNode;
  /** Escape inside the card: Later, Close or Cancel. */
  onEscape?: () => void;
}) {
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // Only keys pressed in the card itself, not in a dialog it opened (React passes those up through the portal).
    if (e.key !== "Escape" || !onEscape || !e.currentTarget.contains(e.target as Node)) return;
    e.preventDefault();
    onEscape();
  };
  return (
    <section aria-label={label} onKeyDown={onKeyDown}>
      <div className="flex min-w-0 flex-col gap-2 rounded-lg bg-sheet p-2 text-ink shadow-float max-sm:rounded-md">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="flex size-9 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_oklab,var(--color-splash)_14%,var(--color-sheet))] text-splash-ink"
          >
            {icon}
          </span>
          <div className="min-w-0 grow">
            <div className="flex min-w-0 items-center gap-2">
              <p className="min-w-0 truncate text-ui font-semibold">{title}</p>
            </div>
            <div className="text-micro text-ink-muted">{detail}</div>
            {children}
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2">{actions}</div>
      </div>
    </section>
  );
}

const elapsedWords = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** While the update runs: which step the VM is at, read from its live status, and how long it has taken. */
function Progress({ run }: { run: Extract<ImageRun, { phase: "updating" }> }) {
  const { status } = useVmLive(run.space);
  const [wentDown, setWentDown] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (status !== "running" && status !== "stopping") setWentDown(true);
  }, [status]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const step = wentDown ? (status === "running" ? 3 : 2) : 1;
  const words =
    step === 1
      ? "Stopping its jobs and the VM"
      : step === 2
        ? `Starting on ${run.to}`
        : "Setting up the environment file again";
  return (
    <CardFrame
      label="Space update"
      icon={<CubeIcon className="size-5" />}
      title={`Updating ${run.space.name}`}
      detail={
        <span role="status">
          {`Step ${step} of 3: ${words}`}
          <span className="tabular-nums">{` · ${elapsedWords(now - run.startedAt)}`}</span>
        </span>
      }
      actions={null}
    >
      <div className="mt-2">
        <Meter label="Space update progress" warn={false} value={step} max={3} />
      </div>
    </CardFrame>
  );
}

/** "Update when jobs finish": watches the space's jobs and starts the update once none is running. */
function Waiting({
  run,
  control,
}: {
  run: Extract<ImageRun, { phase: "waiting" }>;
  control: ImageRunControl;
}) {
  const jobs = useTool("jobs.list", {}, { space: run.space.id, refetchInterval: 5000 });
  const running = (jobs.data?.items ?? []).filter(
    (j) => j.status === "running" || j.status === "waiting",
  ).length;
  const { start } = control;
  useEffect(() => {
    if (jobs.isSuccess && running === 0) void start(run.space, run.to);
  }, [jobs.isSuccess, running, start, run]);
  return (
    <CardFrame
      label="Space update"
      icon={<CubeIcon className="size-5" />}
      title={`${run.space.name} updates when its jobs finish`}
      detail={
        <span role="status">
          {jobs.isSuccess ? `${pluralise(running, "job")} still running. ` : ""}Keep TurnPanel open until
          then.
        </span>
      }
      onEscape={control.clear}
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={control.clear}>
            Cancel
          </Button>
          <Button size="sm" variant="tonal" onClick={() => void start(run.space, run.to)}>
            Update now
          </Button>
        </>
      }
    />
  );
}

/** The outcome, until it is closed: updated, rolled back, or not updated with the reason and Try again. */
function Result({ run, control }: { run: ImageRun; control: ImageRunControl }) {
  if (run.phase !== "updated" && run.phase !== "rolledBack" && run.phase !== "failed") return null;
  const ok = run.phase === "updated";
  return (
    <CardFrame
      label="Space update"
      icon={ok ? <CheckCircleIcon className="size-5" /> : <CubeIcon className="size-5" />}
      title={
        ok
          ? `${run.space.name} is updated`
          : run.phase === "rolledBack"
            ? `${run.space.name} went back to ${run.back}`
            : `${run.space.name} wasn't updated`
      }
      detail={
        <span role={ok ? "status" : "alert"} className={ok ? "" : "text-warning-ink"}>
          {ok
            ? `It runs ${run.to} now.`
            : run.phase === "rolledBack"
              ? `${run.to} didn't boot, so it is back on the image it had. Its Runtime settings have the logs.`
              : run.message}
        </span>
      }
      onEscape={control.clear}
      actions={
        <>
          <Button size="sm" variant={ok ? "primary" : "ghost"} onClick={control.clear}>
            Close
          </Button>
          {run.phase === "failed" ? (
            <Button size="sm" variant="tonal" onClick={() => void control.start(run.space, run.to)}>
              Try again
            </Button>
          ) : null}
        </>
      }
    />
  );
}

/** The update that is running or just finished, shown whatever space is open. */
export function ImageRunCard({ control }: { control: ImageRunControl }) {
  const { run } = control;
  if (!run) return null;
  if (run.phase === "updating") return <Progress run={run} />;
  if (run.phase === "waiting") return <Waiting run={run} control={control} />;
  return <Result run={run} control={control} />;
}

/**
 * The prompt to update the open space's base image (base-image.md section 5, "Reminding"): in the same place and
 * style as the app's update card, for someone allowed to update the space, until they update it or put it off.
 * Update space says first what happens (the VM restarts, its running jobs stop, about how long) and, with jobs
 * running, offers to wait for them; Later and Escape put it off for a day (an hour for a security release).
 */
export function SpaceImageCard({ space, control }: { space: Space; control: ImageRunControl }) {
  const { reminder, later } = useImageReminder(space);
  const running = useRunningJobs(space.id);
  const [confirm, setConfirm] = useState(false);
  if (!reminder.behind || !reminder.prompt) return null;
  const release = space.latestImageRelease;
  const go = (wait: boolean) => {
    setConfirm(false);
    if (wait) control.whenJobsFinish(space, reminder.to);
    else void control.start(space, reminder.to);
  };
  return (
    <>
      <CardFrame
        label="Space update available"
        icon={<CubeIcon className="size-5" />}
        title={`Update ${space.name}`}
        detail={
          <>
            <p className="truncate">
              {"New base image "}
              <span className="font-mono font-medium text-splash-ink">{reminder.to}</span>
            </p>
            <p className="truncate">{`You're on ${reminder.from}`}</p>
            {reminder.security ? (
              <p className="mt-1">
                <Chip tone="warning">Security update</Chip>
              </p>
            ) : null}
          </>
        }
        onEscape={later}
        actions={
          <>
            <Button size="sm" variant="ghost" onClick={later}>
              Later
            </Button>
            <Button size="sm" variant="primary" onClick={() => setConfirm(true)}>
              Update space
            </Button>
          </>
        }
      >
        {release?.notes || release?.notesUrl ? (
          <p className="mt-1 text-micro text-ink-muted">
            {release.notes ? <span className="line-clamp-2">{release.notes}</span> : null}
            {release.notesUrl ? (
              <a
                href={release.notesUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex items-center gap-1 font-medium text-splash-ink underline-offset-2 hover:underline"
              >
                What's new
                <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3" />
              </a>
            ) : null}
          </p>
        ) : null}
        <p role="status" className="sr-only">
          {`${reminder.security ? "A security update" : "An update"} to ${space.name}'s base image is available: ${reminder.to}.`}
        </p>
      </CardFrame>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Update ${space.name}?`}
        confirmLabel={running > 0 ? "Update now" : "Update and restart"}
        cancelLabel="Not now"
        onConfirm={() => go(false)}
        {...(running > 0 ? { secondary: { label: "Update when jobs finish", onClick: () => go(true) } } : {})}
      >
        <p>
          The space's VM restarts on {reminder.to}. It usually takes a minute or two, longer when its
          environment file installs many packages. Its files, homes and installed harnesses stay; the system
          layer is set up again from the environment file. If the new image doesn't boot, the space goes back
          to {reminder.from}.
        </p>
        <p className={running > 0 ? "text-warning-ink" : ""}>{restartWords(running)}</p>
      </ConfirmDialog>
    </>
  );
}
