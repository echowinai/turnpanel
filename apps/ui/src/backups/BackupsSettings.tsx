import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { effectiveSpaceRole } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { isAdminRole, useSession } from "../auth/session";
import { EmptyState, Group, ListRow, Loaded, Outcome, Sections, Switch } from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";
import { backupsKey, useBackups, useBackupsMutation } from "./api";
import { RestorePoints } from "./RestorePoints";
import { TargetsGroup } from "./Targets";
import type { ShareBackup } from "./types";

/** Settings > Backups (section 8): the places to back up to with their plans, then the restore points. Admins. */
export function BackupsSection() {
  const me = useSession().data;
  if (!me || !isAdminRole(me.role))
    return (
      <EmptyState title="Backups are for organization admins">
        Ask an admin to back up this organization or to bring something back from a backup.
      </EmptyState>
    );
  return (
    <Sections>
      <TargetsGroup />
      <RestorePoints orgAdmin />
    </Sections>
  );
}

/**
 * A space's backups, under Settings > Placement and backups (section 8): its restore points and the same browse and
 * restore, scoped to it, for the space's admins; and "Back up this folder" for each shared host folder.
 */
export function SpaceBackups() {
  const space = useSpace();
  const me = useSession().data;
  if (!me) return null;
  const orgAdmin = isAdminRole(me.role);
  if (effectiveSpaceRole(me, space) !== "admin")
    return (
      <Group title="Backups">
        <EmptyState title="Only space admins see this space's backups">
          Ask an admin of {space.name} to bring back a file or the whole space from a backup.
        </EmptyState>
      </Group>
    );
  return (
    <>
      <RestorePoints spaceId={space.id} orgAdmin={orgAdmin} />
      {orgAdmin ? (
        <p className="text-micro text-ink-subtle">
          Where and when the organization backs up is in{" "}
          <Link className="underline" to="/settings/backups">
            Settings, Backups
          </Link>
          .
        </p>
      ) : null}
      {space.kind === "regular" ? <ShareBackups /> : null}
    </>
  );
}

/** "Back up this folder" per shared host folder (section 4): off by default. */
function ShareBackups() {
  const space = useSpace();
  const client = useQueryClient();
  const folders = useTool("space.folders.list", {}, { space: space.id });
  const shares = useBackups("backups.shares.list", { spaceId: space.id });
  const key = backupsKey("backups.shares.list", { spaceId: space.id });
  const set = useBackupsMutation("backups.shares.set", {
    onSuccess: (r) =>
      client.setQueryData<{ items: ShareBackup[] }>(key, (prev) => ({
        items: [...(prev?.items ?? []).filter((s) => s.shareId !== r.shareId), r],
      })),
  });
  const on = (id: string) => shares.data?.items.find((s) => s.shareId === id)?.backup ?? false;
  return (
    <Group
      title="Shared host folders"
      note="Folders from the host computer aren't backed up unless you turn them on here. Large folders make every backup bigger."
    >
      <Loaded
        query={folders}
        label="Loading shared folders"
        rows={2}
        isEmpty={(d) => d.items.length === 0}
        empty="No host folder is shared with this space."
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
                    <span className="text-micro text-ink-muted max-sm:sr-only">
                      {on(f.id) ? "Backed up" : "Not backed up"}
                    </span>
                    <Switch
                      label={`Back up /mnt/${f.mountName}`}
                      checked={on(f.id)}
                      disabled={shares.isPending || set.isPending}
                      onCheckedChange={(backup) => set.mutate({ spaceId: space.id, shareId: f.id, backup })}
                    />
                  </>
                }
              />
            ))}
          </ul>
        )}
      </Loaded>
      <Outcome error={set.error ?? shares.error} />
    </Group>
  );
}
