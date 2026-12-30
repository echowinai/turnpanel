import { useQueryClient } from "@tanstack/react-query";
import type { Space } from "@turnpanel/api";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool, useToolMutation } from "../api/hooks";
import type { ToolInput, ToolOutput } from "../api/tools";
import { Button } from "../design/button";
import { formatBytes } from "../design/format";
import {
  Callout,
  ErrorBlock,
  FormDialog,
  Group,
  Outcome,
  Select,
  SettingRow,
  SettingsList,
  SettingsSkeleton,
} from "../design/kit";
import { useSpace } from "../spaces/SpaceLayout";
import { spacePath } from "../spaces/sections";
import { MigrationRows, MigrationWarnings } from "./Migrate";

type SwitchInput = ToolInput<"space.migrate">;

type Destination = ToolOutput<"nodes.list">["items"][number];
type Move = ToolOutput<"nodes.list">["moves"][number];

export function useContainerSupport(
  space: Pick<Space, "id" | "homeNodeId" | "homeNodeName" | "role" | "sandbox">,
) {
  const can = useCan(space);
  const machine = useTool("machine.get", {}, { enabled: can("machine.get"), retry: false });
  const nodes = useTool(
    "nodes.list",
    { moveSpaceId: space.id },
    {
      enabled: space.sandbox === "vm" && can("nodes.list"),
      retry: false,
      refetchInterval: (q) => (q.state.data?.moves.some((m) => !m.finishedAt) ? 1500 : 10000),
    },
  );
  const node = nodes.data?.items.find((n) => n.id === space.homeNodeId);
  const containers = machine.data?.containers;
  const local = node
    ? !node.removedAt && node.online && node.capabilities.container
    : containers?.available === true;
  const targets = (nodes.data?.items ?? []).filter(
    (n) =>
      n.id !== space.homeNodeId &&
      !n.removedAt &&
      n.role !== "witness" &&
      n.capabilities.container &&
      n.online,
  );
  const remote = can("spaces.move") && !local && targets.length > 0;
  const known = Boolean(node || containers || remote);
  const why = [containers?.reason, containers?.howToFix].filter(Boolean).join(" ");
  return {
    known,
    available: local || remote,
    remote,
    targets,
    nodes,
    reason: why
      ? `Containers can't run on ${space.homeNodeName}: ${why} Connect a Linux container node to switch this space.`
      : `Containers can't run on ${space.homeNodeName}. Connect a Linux container node to switch this space.`,
  };
}

function RemoteSwitch({
  space,
  targets,
  open,
  onOpenChange,
  record,
  refresh,
}: {
  space: Space;
  targets: Destination[];
  open: boolean;
  onOpenChange: (value: boolean) => void;
  record?: Move;
  refresh: () => void;
}) {
  const [selected, select] = useState(targets[0]?.id);
  const [submitted, setSubmitted] = useState<Move>();
  const [ack, setAck] = useState(false);
  const target = targets.find((t) => t.id === (record && !record.finishedAt ? record.to : selected));
  const move = useToolMutation("spaces.move", {
    onSuccess: (m) => {
      setSubmitted(m);
      refresh();
    },
  });
  const current = record && (!submitted || record.startedAt === submitted.startedAt) ? record : submitted;
  const running = current && !current.finishedAt;
  const folders = move.error?.details?.folders;
  const done = current?.state === "done";
  return (
    <FormDialog open={open} onOpenChange={onOpenChange} title={`Switch ${space.name} to a container`}>
      <div className="flex flex-col gap-4 text-ui">
        {(targets.length > 1 || !target) && !running ? (
          <Select
            label="Container node"
            value={target?.id ?? ""}
            options={targets.map((n) => ({ value: n.id, label: n.name }))}
            onValueChange={(id) => {
              select(id);
              setAck(false);
              move.reset();
            }}
          />
        ) : null}
        <p>
          Move {space.name} from {space.homeNodeName} to {target?.name ?? "a Linux container node"}. Its ID,
          jobs, history, files, members and secrets move with it.
        </p>
        <p>
          The VM stops during copying and verification. The original disk stays on {space.homeNodeName} for
          recovery. The container shares the destination’s Linux kernel and has no GPU. Import the shared
          browser profile in Runtime before opening Chromium.
        </p>
        {running ? <p role="status">Switch in progress · {current.state}</p> : null}
        {current?.error ? (
          <Callout tone="warning" title={done ? "Moved with a warning" : "Switch failed"}>
            {current.error}
          </Callout>
        ) : null}
        <Outcome error={move.error} />
        {Array.isArray(folders) && folders.length > 0 ? (
          <label>
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> Move without
            the shared host folders listed above
          </label>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {running || done ? "Close" : "Cancel"}
          </Button>
          {!running && !done ? (
            <Button
              variant="primary"
              disabled={!target || move.isPending || (Array.isArray(folders) && !ack)}
              onClick={() =>
                target &&
                move.mutate({
                  space: space.id,
                  to: target.id,
                  convertToContainer: true,
                  ...(ack ? { acknowledgeFolders: true } : {}),
                })
              }
            >
              Switch to a container
            </Button>
          ) : null}
        </div>
      </div>
    </FormDialog>
  );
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
 * including a move when only a connected Linux node can run containers.
 */
export function SwitchToContainer() {
  const space = useSpace();
  const can = useCan(space);
  const support = useContainerSupport(space);
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const record = support.nodes.data?.moves.find((m) => m.spaceId === space.id && m.from === space.homeNodeId);
  useEffect(() => {
    if (record?.state !== "done") return;
    for (const name of ["spaces.list", "spaces.get", "space.settings.get", "space.runtime"])
      void client.invalidateQueries({ queryKey: ["tool", name] });
  }, [client, record?.state]);
  if (space.kind !== "regular" || space.sandbox !== "vm" || !can("space.migrate")) return null;
  if (!support.known) return null;
  const moving = record && !record.finishedAt;
  const remote = support.remote || Boolean(moving);
  return (
    <Group
      title="Switch to a container"
      note={
        remote
          ? "Move this space to a connected Linux node while keeping its address and history."
          : "A container starts quickly and shares its host’s Linux kernel."
      }
    >
      <SettingsList label="Switch to a container">
        <SettingRow
          label="Run this space in a container"
          hint={
            moving
              ? `Switch in progress · ${record.state}`
              : remote
                ? `Run on ${support.targets.map((t) => t.name).join(", ")}. Review the move first.`
                : support.available
                  ? "Copies everything into a container space and archives this VM. You see what changes first."
                  : support.reason
          }
        >
          <Button
            variant="neutral"
            className="!bg-sheet"
            disabled={!support.available && !moving}
            onClick={() => setOpen(true)}
          >
            {moving ? "View progress" : "Switch"}
          </Button>
        </SettingRow>
      </SettingsList>
      {remote && open ? (
        <RemoteSwitch
          space={space}
          open={open}
          onOpenChange={setOpen}
          targets={support.targets}
          {...(record ? { record } : {})}
          refresh={() => void support.nodes.refetch()}
        />
      ) : !remote && support.available ? (
        <SwitchToContainerDialog open={open} onOpenChange={setOpen} />
      ) : null}
    </Group>
  );
}
