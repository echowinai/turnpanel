import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { roleAllows } from "../api/capabilities";
import { useApi, useTool, useToolMutation } from "../api/hooks";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { Callout, ConfirmDialog } from "../design/kit";

/** One confirmation for the sidebar, Recent and the job header. */
export function MoveJobDialog({
  jobId,
  spaceId,
  onClose,
}: {
  jobId: string;
  spaceId: string;
  onClose(): void;
}) {
  const api = useApi();
  const queries = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSession();
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState("");
  const [folders, setFolders] = useState<string[]>([]);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<Error | null>(null);
  const spaces = useTool("spaces.list", {});
  const plan = useTool(
    "jobs.movePlan",
    { jobId, targetSpaceId: target },
    {
      space: spaceId,
      enabled: Boolean(target),
      staleTime: 0,
      refetchInterval: 3000,
    },
  );
  const move = useToolMutation("jobs.move", { space: spaceId });
  const options =
    spaces.data?.items.filter(
      (s) =>
        s.id !== spaceId &&
        !s.archivedAt &&
        me &&
        roleAllows("act", me, s) &&
        s.name.toLocaleLowerCase().includes(search.toLocaleLowerCase()),
    ) ?? [];
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !move.isPending) onClose();
      }}
      title="Move to space…"
      confirmLabel="Move job"
      pending={move.isPending}
      confirmDisabled={!target || !plan.data || plan.isError || plan.data.running || stopping}
      error={move.error ?? plan.error ?? spaces.error}
      onConfirm={() =>
        move.mutate(
          { jobId, targetSpaceId: target, copyFolders: folders },
          {
            onSuccess: (job) => {
              void queries.invalidateQueries({ queryKey: ["tool"] });
              onClose();
              navigate(`/spaces/${job.spaceId}/jobs/${job.id}`);
            },
          },
        )
      }
    >
      <label className="flex flex-col gap-2">
        Search spaces
        <input
          className="rounded-sm bg-well px-3 py-2"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-2">
        Target space
        <select
          className="rounded-sm bg-well px-3 py-2"
          value={target}
          disabled={move.isPending}
          onChange={(e) => {
            setTarget(e.target.value);
            setFolders([]);
            move.reset();
          }}
        >
          <option value="">Choose a space</option>
          {options.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {spaces.isLoading ? (
        <p role="status">Loading spaces…</p>
      ) : options.length === 0 ? (
        <p>No matching spaces where you can create jobs.</p>
      ) : null}
      {target && plan.isLoading ? <p role="status">Checking the move…</p> : null}
      {plan.data ? (
        <>
          <p>
            Move from {plan.data.sourceName} to {plan.data.targetName}, including{" "}
            {plan.data.jobIds.length - 1} helpers.
          </p>
          <ul className="list-disc pl-5 space-y-2">
            {plan.data.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
          {plan.data.running ? (
            <Callout tone="warning" title="Stop the current turn first">
              <p>Wait for the job and its helpers to finish, or stop their current turns before moving.</p>
              <Button
                variant="neutral"
                disabled={stopping}
                onClick={() => {
                  setStopping(true);
                  setStopError(null);
                  void Promise.all(
                    plan.data.jobIds.map((id) =>
                      api.callTool("jobs.stop", { jobId: id }, { space: spaceId }),
                    ),
                  )
                    .then(() => plan.refetch())
                    .catch((error: Error) => setStopError(error))
                    .finally(() => setStopping(false));
                }}
              >
                Stop current turns
              </Button>
            </Callout>
          ) : null}
          {stopError ? <p role="alert">{stopError.message}</p> : null}
          {plan.data.folders.length ? (
            <fieldset className="flex flex-col gap-2">
              <legend>Also copy these folders</legend>
              {plan.data.folders.map((f) => (
                <label key={f.path} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    disabled={move.isPending}
                    checked={folders.includes(f.path)}
                    onChange={(e) =>
                      setFolders((old) =>
                        e.target.checked ? [...old, f.path] : old.filter((p) => p !== f.path),
                      )
                    }
                  />
                  {f.path} ({(f.bytes / 1024 / 1024).toFixed(1)} MB estimated)
                </label>
              ))}
              <p>Folders that can be rebuilt are left out. Existing target folders are never overwritten.</p>
            </fieldset>
          ) : null}
        </>
      ) : null}
    </ConfirmDialog>
  );
}
