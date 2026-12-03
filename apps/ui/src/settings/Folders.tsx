import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { pluralise } from "../design/format";
import { Check, Chip, ConfirmDialog, EmptyState, Group, ListRow, Loaded, Outcome } from "../design/kit";
import { inDesktopShell, pickFolder } from "../shell/desktop";
import { useSpace } from "../spaces/SpaceLayout";
import { HostFolderPicker } from "./HostFolderPicker";

/**
 * Shared host folders (screens.md section 5). Sharing or unsharing restarts the space, and says so before it does.
 * The folder is chosen by browsing the host (HostFolderPicker), which works in a browser too. The desktop app
 * also offers its native dialog, and the full path can still be typed.
 */
export function FoldersSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const folders = useTool("space.folders.list", {}, { space: space.id });
  const jobs = useTool("jobs.list", {}, { space: space.id });
  const running = (jobs.data?.items ?? []).filter(
    (j) => j.status === "running" || j.status === "waiting",
  ).length;
  const refresh = () => void client.invalidateQueries({ queryKey: ["tool", "space.folders.list"] });
  const add = useToolMutation("space.folders.add", {
    space: space.id,
    onSuccess: () => {
      setPath("");
      setConfirmAdd(false);
      setRisk(null);
      setAcknowledged(false);
      refresh();
    },
    // A typed path the server finds risky comes back with its risk: the dialog then asks to confirm it.
    onError: (e) => {
      const d = e.details as { reason?: string; risk?: string } | undefined;
      if (d?.reason === "risk_unacknowledged" && d.risk) setRisk(d.risk);
    },
  });
  const remove = useToolMutation("space.folders.remove", {
    space: space.id,
    onSuccess: () => {
      setRemoving(null);
      refresh();
    },
  });
  const pathId = useId();
  const [path, setPath] = useState("");
  const [readOnly, setReadOnly] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [confirmAdd, setConfirmAdd] = useState(false);
  /** What the chosen folder would expose (the home or data folder and the folders around them), when risky. */
  const [risk, setRisk] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const desktop = inDesktopShell();
  // Where the deployment closes the host (TurnPanel Cloud), its folders are never shared.
  const sharing = folders.data?.sharing !== false;
  const mayEdit = can("space.folders.add") && sharing;
  const restartWords =
    running === 0
      ? "No jobs are running."
      : `${pluralise(running, "job")} ${running === 1 ? "is" : "are"} running. Each gets a stop request and 10 seconds, then becomes interrupted.`;

  if (!sharing)
    return (
      <Group title="Shared host folders">
        <EmptyState title="Folders stay on this computer">
          This computer runs every space in a sandbox and doesn't share its own folders with spaces. Keep
          files in the space itself, in /space or /work.
        </EmptyState>
      </Group>
    );

  return (
    <>
      <Group
        title="Shared host folders"
        note="Each folder on the host appears in the space at /mnt/<name>. Reads and writes are slower than the space's own disk."
      >
        <Loaded
          query={folders}
          label="Loading shared folders"
          empty={
            <EmptyState title="No host folder is shared">
              Share one below to give this space its files.
            </EmptyState>
          }
          isEmpty={(d) => d.items.length === 0}
        >
          {(d) => (
            <ul className="flex flex-col gap-1">
              {d.items.map((f) => (
                <ListRow
                  key={f.id}
                  title={<span className="font-mono">/mnt/{f.mountName}</span>}
                  detail={
                    <span className="font-mono" title={f.hostPath}>
                      {f.hostPath}
                    </span>
                  }
                  trailing={
                    <>
                      <Chip tone={f.mode === "rw" ? "warning" : "neutral"}>
                        {f.mode === "rw" ? "Read and write" : "Read only"}
                      </Chip>
                      {mayEdit ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setRemoving({ id: f.id, name: f.mountName })}
                        >
                          Stop sharing
                        </Button>
                      ) : null}
                    </>
                  }
                />
              ))}
            </ul>
          )}
        </Loaded>
      </Group>
      {mayEdit ? (
        <Group title="Share a folder">
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (path.trim()) setConfirmAdd(true);
            }}
          >
            <div className="flex flex-col gap-2 text-ui font-medium text-ink-muted">
              <label htmlFor={pathId}>Folder on the host</label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id={pathId}
                  aria-describedby={`${pathId}-hint`}
                  className={`${field} min-w-0 flex-1`}
                  value={path}
                  onChange={(e) => {
                    setPath(e.target.value);
                    setRisk(null);
                    setAcknowledged(false);
                  }}
                />
                <Button variant="neutral" className="shrink-0" onClick={() => setBrowsing(true)}>
                  Browse folders
                </Button>
                {desktop ? (
                  <Button
                    variant="ghost"
                    className="shrink-0"
                    onClick={() =>
                      void pickFolder("Choose a folder to share").then(
                        (p) => p && setPath(p),
                        (e: unknown) =>
                          setPickError(e instanceof Error ? e.message : "The folder picker didn't open."),
                      )
                    }
                  >
                    Use the system dialog
                  </Button>
                ) : null}
              </div>
              <span id={`${pathId}-hint`} className="text-micro font-normal text-ink-subtle">
                Browse for it, or type the full path on the host computer.
              </span>
            </div>
            <Check
              label="Read only"
              hint="The space can read the folder but not change it."
              checked={readOnly}
              onCheckedChange={setReadOnly}
            />
            {pickError ? <Outcome error={new Error(pickError)} /> : null}
            <Button type="submit" variant="primary" className="self-start" disabled={!path.trim()}>
              Share folder
            </Button>
          </form>
        </Group>
      ) : null}
      <HostFolderPicker
        open={browsing}
        onOpenChange={setBrowsing}
        onChoose={(p, r) => {
          setPath(p);
          setRisk(r ?? null);
          setAcknowledged(false);
          setPickError(null);
        }}
      />
      <ConfirmDialog
        open={confirmAdd}
        onOpenChange={setConfirmAdd}
        title="Share this folder?"
        confirmLabel="Share and restart"
        pending={add.isPending}
        // The risk shows as its own warning, so the server's asking to confirm it isn't shown as an error too.
        error={
          risk && (add.error?.details as { reason?: string } | undefined)?.reason === "risk_unacknowledged"
            ? null
            : add.error
        }
        {...(risk ? { danger: true, confirmDisabled: !acknowledged } : {})}
        onConfirm={() =>
          add.mutate({
            hostPath: path.trim(),
            mode: readOnly ? "ro" : "rw",
            ...(risk && acknowledged ? { acknowledgeRisk: true } : {}),
          })
        }
      >
        <p>
          <span className="font-mono">{path.trim()}</span> becomes visible in {space.name}
          {readOnly ? ", read only" : ", and anything in the space can change or delete its files"}. The space
          restarts to apply it. {restartWords}
        </p>
        {risk ? (
          <div className="mt-3 flex flex-col gap-2 rounded-sm bg-[color-mix(in_oklab,var(--color-warning)_14%,var(--color-sheet))] px-3 py-2">
            <p className="text-ui text-ink">{risk}</p>
            <Check
              label="Share it anyway"
              hint="Only organization admins can share a folder like this."
              checked={acknowledged}
              onCheckedChange={setAcknowledged}
            />
          </div>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title="Stop sharing this folder?"
        confirmLabel="Stop sharing and restart"
        pending={remove.isPending}
        error={remove.error}
        onConfirm={() => removing && remove.mutate({ folderId: removing.id })}
      >
        <p>
          /mnt/{removing?.name} goes away from {space.name}. The folder on the host is not touched. The space
          restarts to apply it. {restartWords}
        </p>
      </ConfirmDialog>
    </>
  );
}
