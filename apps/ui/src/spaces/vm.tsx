import { ArrowPathIcon, PauseIcon, PlayIcon } from "@heroicons/react/20/solid";
import { useQueryClient } from "@tanstack/react-query";
import type { Space, SpaceVmStatus } from "@turnpanel/api";
import { type ReactNode, useEffect, useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { pluralise } from "../design/format";
import { ConfirmDialog } from "../design/kit";
import { type DotLook, StatusDot } from "../design/status-dot";
import { Tip } from "../design/tip";
import { toast } from "../design/toast";
import { useRemembered } from "../recents/widget-cache";
import { useRuntimeLive } from "../settings/useRuntimeLive";

/** The status dot for each VM state. */
export const VM_DOT: Record<SpaceVmStatus, DotLook> = {
  running: "ok",
  starting: "running",
  restarting: "running",
  stopping: "running",
  stopped: "off",
  crashed: "failed",
  unavailable: "failed",
};

export const VM_WORD: Record<SpaceVmStatus, string> = {
  running: "Running",
  starting: "Starting",
  restarting: "Restarting",
  stopping: "Pausing",
  stopped: "Paused",
  crashed: "Stopped unexpectedly",
  unavailable: "Offline",
};

export function useRunningJobs(spaceId: string): number {
  const jobs = useTool("jobs.list", {}, { space: spaceId });
  return (jobs.data?.items ?? []).filter((j) => j.status === "running" || j.status === "waiting").length;
}

export function restartWords(running: number): string {
  return running === 0
    ? "No jobs are running."
    : `${pluralise(running, "job")} ${running === 1 ? "is" : "are"} running. Each gets a stop request and 10 seconds, then becomes interrupted. When the space is back you choose whether to continue it.`;
}

/** A space's VM as it is now: the stream's status when one has arrived, else the space's own, and its readings. */
export function useVmLive(space: Pick<Space, "id" | "kind" | "status">) {
  const live = useRuntimeLive(space.id, space.kind === "regular");
  const status = live.status ?? space.status;
  // The last readings stand in until the stream's first event, however old (a VM's size rarely changes), but never
  // for a VM that isn't running.
  const metrics = useRemembered(
    space.kind === "regular" ? `vm.${space.id}` : null,
    live.metrics,
    Number.POSITIVE_INFINITY,
  );
  return { status, metrics: status === "running" ? metrics : undefined };
}

/**
 * Start, restart and stop for a space's VM (space.start, space.restart, space.stop), each asking first and saying
 * which jobs it cuts off. `dialogs` must be rendered for the confirmations to show.
 */
export function useVmControls(space: Pick<Space, "id" | "kind" | "status" | "role">) {
  const client = useQueryClient();
  const can = useCan(space);
  const running = useRunningJobs(space.id);
  const { status } = useVmLive(space);
  const [confirm, setConfirm] = useState<"restart" | "stop" | null>(null);
  const done = () => {
    setConfirm(null);
    void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
    void client.invalidateQueries({ queryKey: ["tool", "spaces.get"] });
  };
  const failed = (title: string) => (e: Error) => toast({ title, body: e.message, tone: "error" });
  const restart = useToolMutation("space.restart", { space: space.id, onSuccess: done });
  const stop = useToolMutation("space.stop", { space: space.id, onSuccess: done });
  const start = useToolMutation("space.start", { space: space.id, onSuccess: done });
  const stopped = status === "stopped" || status === "crashed";
  const settled = status === "running" || stopped;
  const dialogs: ReactNode = (
    <>
      <ConfirmDialog
        open={confirm === "restart"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title="Restart the space?"
        confirmLabel="Restart"
        pending={restart.isPending}
        error={restart.error}
        onConfirm={() => restart.mutate({})}
      >
        <p>{restartWords(running)}</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirm === "stop"}
        onOpenChange={(o) => !o && setConfirm(null)}
        title="Pause the space?"
        confirmLabel="Pause"
        danger
        pending={stop.isPending}
        error={stop.error}
        onConfirm={() => stop.mutate({})}
      >
        <p>
          The space's sandbox shuts down and stays off until you resume it or a job starts. Its files are
          kept. {restartWords(running)}
        </p>
      </ConfirmDialog>
    </>
  );
  return {
    status,
    stopped,
    settled,
    may: { start: can("space.start"), restart: can("space.restart"), stop: can("space.stop") },
    start: () => start.mutate({}, { onError: failed("Couldn't start the space") }),
    starting: start.isPending,
    askRestart: () => setConfirm("restart"),
    askStop: () => setConfirm("stop"),
    error: confirm ? null : (start.error ?? restart.error ?? stop.error),
    dialogs,
  };
}

const toolButton =
  "inline-flex size-6 items-center justify-center rounded-sm text-ink-subtle transition-[color,background-color,transform] duration-[140ms] hover:bg-wash hover:text-ink active:scale-[.94] disabled:pointer-events-none disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-splash/50 coarse:size-10";

/** The sandbox's state as a dot after the space's name in the sidebar header, in words as its tooltip and label. */
export function VmDot({ space }: { space: Space }) {
  const { status } = useVmLive(space);
  if (space.kind !== "regular") return null;
  const state = `Sandbox ${VM_WORD[status].toLowerCase()}`;
  return (
    <span
      role="img"
      aria-label={state}
      title={state}
      className="flex size-5 shrink-0 items-center justify-center"
    >
      <StatusDot look={VM_DOT[status]} small />
    </span>
  );
}

/**
 * Pause (stop), Resume (start) and Restart for someone who may, laid over the right end of the space name's row
 * in the sidebar header. Nothing for Computer, which has no VM, or for someone who may do none of them. `busy`
 * says the VM is changing state, so the header keeps them in view.
 */
export function VmActions({ space, onBusy }: { space: Space; onBusy?: (busy: boolean) => void }) {
  const vm = useVmControls(space);
  const busy = !vm.settled;
  useEffect(() => onBusy?.(busy), [busy, onBusy]);
  if (space.kind !== "regular") return null;
  if (!vm.may.start && !vm.may.stop && !vm.may.restart) return null;
  return (
    <section aria-label="Virtual machine" className="flex items-center gap-0.5">
      {vm.stopped && vm.may.start ? (
        <Tip label="Resume the sandbox" side="bottom">
          <button
            type="button"
            aria-label="Resume the sandbox"
            className={toolButton}
            disabled={vm.starting}
            onClick={vm.start}
          >
            <PlayIcon aria-hidden="true" className="size-4" />
          </button>
        </Tip>
      ) : null}
      {!vm.stopped && vm.may.stop ? (
        <Tip label="Pause the sandbox: it shuts down and keeps its files" side="bottom">
          <button
            type="button"
            aria-label="Pause the sandbox"
            className={toolButton}
            disabled={vm.status !== "running"}
            onClick={vm.askStop}
          >
            <PauseIcon aria-hidden="true" className="size-4" />
          </button>
        </Tip>
      ) : null}
      {vm.may.restart ? (
        <Tip label="Restart the sandbox" side="bottom">
          <button
            type="button"
            aria-label="Restart the sandbox"
            className={toolButton}
            disabled={busy}
            onClick={vm.askRestart}
          >
            <ArrowPathIcon
              aria-hidden="true"
              className={`size-4 ${busy ? "motion-safe:animate-spin" : ""}`}
            />
          </button>
        </Tip>
      ) : null}
      {vm.dialogs}
    </section>
  );
}
