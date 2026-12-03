import { useQueryClient } from "@tanstack/react-query";
import { SPACE_ROLES, type SpaceRole } from "@turnpanel/api";
import { useState } from "react";
import { useCan } from "../api/capabilities";
import { toolKey, useTool, useToolMutation } from "../api/hooks";
import { useSignInMethods } from "../auth/turnpanel";
import { Button } from "../design/button";
import {
  ConfirmDialog,
  Group,
  Loaded,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
} from "../design/kit";
import { NeedsServerNotice } from "../people/NeedsServer";
import { useSpace } from "../spaces/SpaceLayout";

const ROLES = SPACE_ROLES.map((r) => ({
  value: r,
  label: { viewer: "Viewer", member: "Member", admin: "Admin" }[r],
  hint: { viewer: "Can read", member: "Can work", admin: "Can manage" }[r],
}));
const roleWord = (r: SpaceRole) => ROLES.find((o) => o.value === r)?.label ?? r;

function ServerPeopleSettings() {
  const space = useSpace();
  const client = useQueryClient();
  const can = useCan(space);
  const members = useTool("space.members.list", {}, { space: space.id });
  // Names come from the workspace list, which only workspace admins may read; others see "A member".
  const mayName = can("people.list");
  const people = useTool("people.list", {}, { enabled: mayName });
  const set = useToolMutation("space.members.set", {
    space: space.id,
    onSuccess: () => void client.invalidateQueries({ queryKey: toolKey("space.members.list", space.id) }),
  });
  const [adding, setAdding] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const names = new Map((people.data?.items ?? []).map((p) => [p.id, p.name || p.email || "You"]));
  const inSpace = new Set((members.data?.items ?? []).map((m) => m.personId));
  const candidates = (people.data?.items ?? []).filter((p) => !inSpace.has(p.id) && !p.removedAt);
  const mayManage = can("space.members.set");
  const nameOf = (id: string) => names.get(id) ?? "A member";

  return (
    <Group title="Members">
      <Loaded
        query={members}
        label="Loading members"
        skeleton={<SettingsSkeleton label="Loading members" rows={3} />}
      >
        {(d) => (
          <SettingsList label="Members">
            {d.items.map((m) => (
              <SettingRow key={m.personId} label={nameOf(m.personId)}>
                {mayManage ? (
                  <>
                    <Select
                      size="sm"
                      className="!bg-sheet !w-32"
                      label={`Role of ${nameOf(m.personId)}`}
                      value={m.role}
                      options={ROLES}
                      disabled={set.isPending}
                      onValueChange={(role) => set.mutate({ personId: m.personId, role })}
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${nameOf(m.personId)}`}
                      disabled={set.isPending}
                      onClick={() => setRemoving(m.personId)}
                    >
                      Remove
                    </Button>
                  </>
                ) : (
                  <span className="text-ui text-ink-muted">{roleWord(m.role)}</span>
                )}
              </SettingRow>
            ))}
            {mayManage && mayName ? (
              <SettingRow
                label="Add a person"
                hint={
                  candidates.length === 0
                    ? "Everyone in the organization is already here."
                    : "They join as a member."
                }
              >
                {candidates.length > 0 ? (
                  <>
                    <Select
                      size="sm"
                      className="!bg-sheet !w-48"
                      label="Add a person"
                      placeholder="Choose a person"
                      value={adding}
                      options={[
                        { value: "", label: "Choose a person" },
                        ...candidates.map((p) => ({ value: p.id, label: p.name || p.email || "You" })),
                      ]}
                      onValueChange={setAdding}
                    />
                    <Button
                      size="sm"
                      className="!bg-sheet"
                      variant="neutral"
                      disabled={!adding || set.isPending}
                      onClick={() =>
                        set.mutate({ personId: adding, role: "member" }, { onSuccess: () => setAdding("") })
                      }
                    >
                      Add
                    </Button>
                  </>
                ) : null}
              </SettingRow>
            ) : null}
          </SettingsList>
        )}
      </Loaded>
      <Outcome error={set.error} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={`Remove ${removing ? nameOf(removing) : ""}?`}
        confirmLabel="Remove"
        danger
        pending={set.isPending}
        error={set.error}
        onConfirm={() =>
          removing && set.mutate({ personId: removing, role: null }, { onSuccess: () => setRemoving(null) })
        }
      >
        <p>They lose access to this space and its jobs. Their work stays, and you can add them again.</p>
      </ConfirmDialog>
    </Group>
  );
}

/** A space's members in a Server organization; in Personal there is one person, and why. */
export function PeopleSettings() {
  const methods = useSignInMethods();
  if (methods.isPending) return null;
  if (methods.data?.personal)
    return (
      <Group title="People">
        <NeedsServerNotice />
      </Group>
    );
  return <ServerPeopleSettings />;
}
