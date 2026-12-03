import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import type { ApiClient } from "../api/client";
import { useApi, useTool, useToolMutation } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { SpaceBackups } from "../backups/BackupsSettings";
import { Button, field } from "../design/button";
import { pluralise } from "../design/format";
import { ConfirmDialog, Group, Labeled, Outcome, Sections, SettingRow, SettingsList } from "../design/kit";
import { toast } from "../design/toast";
import { useSpace } from "../spaces/SpaceLayout";

export function PlacementSettings() {
  const space = useSpace();
  return (
    <Sections>
      <Group title="Home node" note="Where this space runs.">
        <SettingsList label="Placement">
          <SettingRow label="Home node" hint="The machine that runs the space's VM.">
            <span className="truncate font-mono text-ui text-ink-muted" title={space.homeNodeName}>
              {space.homeNodeName}
            </span>
          </SettingRow>
        </SettingsList>
      </Group>
      <SpaceBackups />
    </Sections>
  );
}

function showCleanupWarning(
  api: ApiClient,
  spaceId: string,
  name: string,
  cleanup: NonNullable<ToolOutput<"spaces.delete">["cleanup"]>,
) {
  const { warnings, ...receipt } = cleanup;
  toast({
    title: `${name} was deleted. Some clean-up is still needed.`,
    body: warnings.join(" "),
    tone: "error",
    action: {
      label: "Retry clean-up",
      run: async () => {
        try {
          const result = await api.callTool("spaces.retryCleanup", { ...receipt, spaceId });
          if (result.warnings.length)
            showCleanupWarning(api, spaceId, name, { ...receipt, warnings: result.warnings });
          else toast({ title: "Space clean-up complete", tone: "success" });
        } catch (error) {
          showCleanupWarning(api, spaceId, name, {
            ...receipt,
            warnings: [error instanceof Error ? error.message : "Couldn't retry clean-up. Try again."],
          });
        }
      },
    },
  });
}

/** Deleting asks the server for what will be lost and a confirmation token, then asks the person to type the name. */
function DeleteDialog({
  open,
  onOpenChange,
  running,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  running: number;
}) {
  const space = useSpace();
  const client = useQueryClient();
  const api = useApi();
  const navigate = useNavigate();
  const [typed, setTyped] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [loss, setLoss] = useState<string | null>(null);
  const ask = useToolMutation("spaces.delete", {
    space: space.id,
    onSuccess: (r) => {
      if (r.deleted) {
        onOpenChange(false);
        if (r.cleanup) showCleanupWarning(api, space.id, space.name, r.cleanup);
        void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
        navigate("/");
      } else {
        setToken(r.confirmationToken);
        setLoss(r.willDelete);
      }
    },
  });
  const close = (o: boolean) => {
    onOpenChange(o);
    if (!o) {
      setTyped("");
      setToken(null);
      setLoss(null);
      ask.reset();
    }
  };
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={close}
      title={`Delete ${space.name}?`}
      confirmLabel={token ? "Delete for good" : "Continue"}
      danger
      pending={ask.isPending}
      error={ask.error}
      onConfirm={() => {
        if (!token) ask.mutate({});
        else if (typed.trim() === space.name) ask.mutate({ confirmationToken: token });
      }}
    >
      {token ? (
        <>
          <p>{loss}</p>
          <p>
            {running === 0
              ? "No jobs are running."
              : `${pluralise(running, "job")} ${running === 1 ? "is" : "are"} running and will be stopped.`}
          </p>
          <Labeled label={`Type ${space.name} to confirm`}>
            <input
              className={field}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
            />
          </Labeled>
        </>
      ) : (
        <p>
          Running sessions are closed, then the space and its data are deleted. This can't be undone. Export
          what you need before you continue.
        </p>
      )}
    </ConfirmDialog>
  );
}

export function DangerSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const can = useCan(space);
  const jobs = useTool("jobs.list", {}, { space: space.id });
  const running = (jobs.data?.items ?? []).filter(
    (j) => j.status === "running" || j.status === "waiting",
  ).length;
  const archive = useToolMutation("spaces.archive", {
    space: space.id,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] });
      navigate("/");
    },
  });
  const [confirm, setConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <Group
        title="Archive or delete"
        note="Export what you need first. Archiving keeps everything and can be undone."
      >
        <SettingsList label="Danger zone">
          <SettingRow
            label="Archive this space"
            hint={
              space.kind === "local"
                ? "Its running jobs stop and it leaves the rail. Data is kept."
                : "Its VM stops and it leaves the rail. Data is kept."
            }
          >
            {can("spaces.archive") ? (
              <Button variant="danger" onClick={() => setConfirm(true)}>
                Archive space
              </Button>
            ) : (
              <span className="text-ui text-ink-muted">Only a space admin can archive a space.</span>
            )}
          </SettingRow>
          <SettingRow label="Delete this space" hint="Deletes the VM and everything in it, for good.">
            {can("spaces.delete") ? (
              <Button variant="danger" onClick={() => setDeleting(true)}>
                Delete space
              </Button>
            ) : (
              <span className="text-ui text-ink-muted">Only a space admin can delete a space.</span>
            )}
          </SettingRow>
        </SettingsList>
        <Outcome error={archive.error} />
      </Group>
      <DeleteDialog open={deleting} onOpenChange={setDeleting} running={running} />
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Archive ${space.name}?`}
        confirmLabel="Archive"
        danger
        pending={archive.isPending}
        error={archive.error}
        onConfirm={() => archive.mutate({ restore: false })}
      >
        <p>
          {running === 0
            ? "No jobs are running."
            : `${pluralise(running, "job")} ${running === 1 ? "is" : "are"} running and will be stopped.`}{" "}
          Files, memory and history are kept, and you can restore the space later.
        </p>
      </ConfirmDialog>
    </>
  );
}
