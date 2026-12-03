import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolInput } from "../api/tools";
import { Button } from "../design/button";
import { formatBytes } from "../design/format";
import {
  Callout,
  ErrorBlock,
  FormDialog,
  Group,
  Outcome,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
} from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";
import { MigrationRows, MigrationWarnings } from "./Migrate";

type SwitchInput = ToolInput<"space.migrate">;

/**
 * Whether the node a space lives on can run container spaces (space-runtime.md section 9.5), and if not, why. The
 * node's own record says so where the person may read the node list; otherwise this machine's does. `reason` is
 * null while it is still being read, and when containers can run.
 */
export function useContainerSupport(space: Pick<Space, "homeNodeId" | "homeNodeName" | "role">): {
  known: boolean;
  available: boolean;
  reason: string | null;
} {
  const can = useCan(space);
  const machine = useTool("machine.get", {}, { enabled: can("machine.get"), retry: false });
  const nodes = useTool("nodes.list", {}, { enabled: can("nodes.list"), retry: false });
  const node = nodes.data?.items.find((n) => n.id === space.homeNodeId);
  const containers = machine.data?.containers;
  const known = Boolean(node) || Boolean(containers);
  const available = node ? !node.removedAt && node.capabilities.container : containers?.available === true;
  if (!known || available) return { known, available, reason: null };
  const why = [containers?.reason, containers?.howToFix].filter(Boolean).join(" ");
  return {
    known,
    available,
    reason: why
      ? `Containers can't run on ${space.homeNodeName}: ${why}`
      : `Containers can't run on ${space.homeNodeName}. They need Linux with container support. Check the Machine page for what is missing.`,
  };
}

/** What a switch asks for: the same space again in a container, everything along, handed over, the VM archived. */
export function switchInput(space: Space, stopRunningJobs = false): SwitchInput {
  return {
    target: {
      name: space.name,
      ...(space.icon ? { icon: space.icon } : {}),
      runtime: "container",
      nodeId: space.homeNodeId,
    },
    options: {
      work: true,
      // A container on the same node runs the same Linux, so node_modules and virtual environments still work.
      leaveOutRebuildable: false,
      handOver: true,
      archiveSource: true,
      stopRunningJobs,
    },
  };
}

/**
 * "Switch to a container" (space-migration.md section 5.1): what changes, what stays behind and how long the space
 * is away, then the plan for this space, then the switch itself. Failing anywhere leaves the VM space running.
 */
export function SwitchToContainerDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const space = useSpace();
  const client = useQueryClient();
  const navigate = useNavigate();
  const input = switchInput(space);
  const plan = useTool("space.migrate.plan", input, {
    space: space.id,
    enabled: open,
    retry: false,
    staleTime: 0,
  });
  const go = useToolMutation("space.migrate", {
    space: space.id,
    onSettled: () => void client.invalidateQueries({ queryKey: ["tool", "spaces.list"] }),
    onSuccess: (r) => {
      onOpenChange(false);
      go.reset();
      if (r.spaceId) navigate(spacePath(r.spaceId));
    },
  });
  const runningJobs =
    go.error?.code === "conflict" && typeof go.error.details?.runningJobs === "number" ? go.error : null;
  const fits = plan.data?.bytes.fits ?? false;
  const gpu = space.resources.gpu === true;
  const name = space.name;

  return (
    <FormDialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) go.reset();
      }}
      title={`Switch ${name} to a container`}
      wide
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (fits && !go.isPending) go.mutate(input);
        }}
      >
        <section aria-label="What changes" className="flex flex-col gap-2 text-ui">
          <h3 className="font-semibold text-ink">What changes</h3>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-ink-muted">
            <li>
              A container starts in under a second and takes memory only as it uses it, but it shares{" "}
              {space.homeNodeName}'s Linux kernel: a flaw in the kernel could let a program out where a VM
              would hold.
            </li>
            <li>Its disk size isn't enforced: the disk in use is measured every few minutes instead.</li>
            {gpu ? <li>It has no GPU, so the GPU this space has now doesn't come along.</li> : null}
            <li>
              {name} becomes a new space with the same name, files, apps, skills, memory, settings, members,
              secrets and environment file. Harnesses, apps and extensions are installed again; automations
              and integrations are handed over to it.
            </li>
            <li>
              Jobs and their history, harness sessions and the agent browser's sign-ins stay in the VM space,
              which is archived at the end with all its data kept, so it can be restored.
            </li>
            <li>
              API keys and links made to this space keep pointing to the archived VM space. Make new ones for
              the container.
            </li>
          </ul>
        </section>

        <Callout title="While it switches">
          {name} pauses while its files are copied: new jobs wait and running ones finish first. That takes
          about as long as copying {plan.data ? formatBytes(plan.data.bytes.copy) : "its files"}. If anything
          fails, {name} stays on its VM and keeps working, and the half-made container says what went wrong,
          with Retry or Delete.
        </Callout>

        {plan.isPending ? <SettingsSkeleton label="Working out the plan" rows={4} /> : null}
        {plan.isError ? <ErrorBlock error={plan.error} onRetry={() => void plan.refetch()} /> : null}
        {plan.data ? (
          <>
            <MigrationRows title="Comes along" rows={plan.data.comesAlong} />
            <MigrationRows title="Stays behind" rows={plan.data.staysBehind} />
            <MigrationWarnings warnings={plan.data.warnings.filter((w) => w.kind !== "too_small")} />
            {fits ? null : (
              <Callout tone="danger" role="alert" title={`${space.homeNodeName} doesn't have room`}>
                {plan.data.warnings.find((w) => w.kind === "too_small")?.text ??
                  `There is ${formatBytes(plan.data.bytes.copy)} to copy and ${
                    plan.data.bytes.available === null
                      ? "the room there is isn't known"
                      : `only ${formatBytes(plan.data.bytes.available)} free`
                  }.`}
              </Callout>
            )}
          </>
        ) : null}

        {runningJobs ? (
          <Callout tone="warning" role="alert" title="Jobs are running">
            <div className="flex flex-col items-start gap-2">
              <p>
                {runningJobs.message} Wait for them to finish, or stop them now: they become interrupted, and
                you can continue each in the archived VM space later.
              </p>
              <Button
                variant="danger"
                size="sm"
                disabled={go.isPending}
                onClick={() => go.mutate(switchInput(space, true))}
              >
                Stop running jobs and switch
              </Button>
            </div>
          </Callout>
        ) : (
          <Outcome error={go.error} />
        )}

        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={!fits || go.isPending}>
            {go.isPending ? "Starting the switch" : "Switch to a container"}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}

/**
 * Runtime settings, "Switch to a container" for a VM space (space-migration.md section 5.1): for organization admins,
 * offered where the space's node can run containers, and otherwise shown off with why.
 */
export function SwitchToContainer() {
  const space = useSpace();
  const can = useCan(space);
  const support = useContainerSupport(space);
  const [open, setOpen] = useState(false);
  if (space.kind !== "regular" || space.sandbox !== "vm" || !can("space.migrate")) return null;
  if (!support.known) return null;
  return (
    <Group
      title="Switch to a container"
      note={`A container is a lighter sandbox than a VM: it starts at once and takes memory only as it uses it, and shares ${space.homeNodeName}'s Linux kernel.`}
    >
      <SettingsList label="Switch to a container">
        <SettingRow
          label="Run this space in a container"
          hint={
            support.available
              ? "Copies everything into a container space and archives this VM. You see what changes first."
              : support.reason
          }
        >
          <Button
            variant="neutral"
            className="!bg-sheet"
            disabled={!support.available}
            onClick={() => setOpen(true)}
          >
            Switch
          </Button>
        </SettingRow>
      </SettingsList>
      {support.available ? <SwitchToContainerDialog open={open} onOpenChange={setOpen} /> : null}
    </Group>
  );
}
