import { useQueryClient } from "@tanstack/react-query";
import type { migrationTools, Space } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { Button } from "../design/button";
import { Callout, ConfirmDialog } from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { migrationOf } from "../rail/markers";
import { MigrationProgress } from "./MigrationProgress";
import { spacePath } from "./sections";

/** How often a migration under way is read again. */
const POLL_MS = 2000;

type MigrationState = migrationTools.MigrationState;

const STATE_WORDS: Record<MigrationState, string> = {
  planning: "Planning",
  creating: "Making the space",
  pausing: "Pausing the old space",
  copying: "Copying files",
  installing: "Installing harnesses, apps and extensions",
  starting: "Starting",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

const settled = (state: string) => state === "done" || state === "failed" || state === "cancelled";

/**
 * Inside a space a migration is making (space-migration.md section 6): its state and step, read every couple of
 * seconds while it runs, with Cancel (which deletes this space); after a failure the error, Retry (which carries
 * on) and Delete. Only the organization admin who started it is in the space until it is done.
 */
export function MigrationBanner({ space }: { space: Space }) {
  const can = useCan(space);
  const client = useQueryClient();
  const navigate = useNavigate();
  const migration = migrationOf(space);
  const migrationId = migration?.migrationId ?? "";
  const view = useTool(
    "space.migrations.get",
    { migrationId },
    {
      enabled: Boolean(migration) && can("space.migrations.get"),
      refetchInterval: (q) => (q.state.data && settled(q.state.data.state) ? false : POLL_MS),
    },
  );
  const [asking, setAsking] = useState<"cancel" | "delete" | null>(null);
  const state = view.data?.state ?? migration?.state;
  const sourceId = view.data?.sourceSpaceId;

  // Done or cancelled changes the space itself (its chip goes, or the space does), so the list is read again.
  useEffect(() => {
    if (state === "done" || state === "cancelled" || state === "failed") {
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      void client.invalidateQueries({ queryKey: ["tool", "spaces.get", space.id] });
    }
    if (state === "cancelled") navigate(sourceId ? spacePath(sourceId) : "/", { replace: true });
  }, [state, client, space.id, sourceId, navigate]);

  const leave = () => {
    void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
    setAsking(null);
    navigate(sourceId ? spacePath(sourceId) : "/");
  };
  const cancel = useToolMutation("space.migrations.cancel", { onSuccess: leave });
  const retry = useToolMutation("space.migrations.retry", {
    onSuccess: (v) => {
      client.setQueryData(toolKey("space.migrations.get", null, { migrationId }), v);
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
    },
  });

  if (!migration || !state || state === "done" || state === "cancelled") return null;
  const phase = ["planning", "creating", "pausing", "copying", "installing", "starting"].indexOf(state);
  const source = view.data?.sourceName ?? "the old space";
  const step = view.data ? view.data.step : migration.step;

  const confirm = (
    <ConfirmDialog
      open={asking !== null}
      onOpenChange={(o) => {
        if (!o) {
          setAsking(null);
          cancel.reset();
        }
      }}
      title={asking === "delete" ? `Delete ${space.name}?` : "Cancel the migration?"}
      confirmLabel={asking === "delete" ? `Delete ${space.name}` : "Cancel migration"}
      cancelLabel={asking === "delete" ? "Keep it" : "Keep migrating"}
      danger
      pending={cancel.isPending}
      error={cancel.error}
      onConfirm={() => cancel.mutate({ migrationId })}
    >
      <p>
        {space.name} will be deleted, with everything copied into it so far. The original space stays in
        place.
      </p>
    </ConfirmDialog>
  );

  if (state === "failed") {
    return (
      <div className="px-4 pt-4 sm:px-6">
        <Callout tone="danger" role="alert" title="The migration stopped">
          <div className="flex flex-col items-start gap-3">
            <p className="[overflow-wrap:anywhere]">
              {view.data?.error ?? step ?? "Something went wrong."} The original space is unchanged.
              {view.data?.error && step ? ` ${step}` : null} Delete removes only the partial copy.
            </p>
            {retry.error ? <p>{retry.error.message}</p> : null}
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="primary"
                disabled={retry.isPending}
                onClick={() => retry.mutate({ migrationId })}
              >
                {retry.isPending ? "Retrying" : "Retry"}
              </Button>
              <Button size="sm" variant="danger" onClick={() => setAsking("delete")}>
                Delete
              </Button>
            </div>
          </div>
        </Callout>
        {confirm}
      </div>
    );
  }

  return (
    <div className="px-4 pt-4 sm:px-6">
      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md bg-well px-4 py-3 text-ui"
      >
        <div className="flex min-w-0 items-center gap-3">
          <StatusDot look="running" small />
          <div className="flex min-w-0 flex-col">
            <span className="font-medium text-ink">
              Migrating from {source}: {STATE_WORDS[state as MigrationState] ?? state}
            </span>
            {step ? <span className="text-micro text-ink-subtle">{step}</span> : null}
          </div>
        </div>
        {state !== "starting" && (
          <Button size="sm" variant="ghost" onClick={() => setAsking("cancel")}>
            Cancel
          </Button>
        )}
      </div>
      {phase >= 0 ? <MigrationProgress step={phase + 1} steps={6} label="Migration step" /> : null}
      {confirm}
    </div>
  );
}
