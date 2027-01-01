import type { Space } from "@turnpanel/api";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { useTool } from "../api/hooks";
import { formatBytes } from "../design/format";
import { StatusDot } from "../design/status-dot";
import { useVmLive, VM_DOT, VM_WORD } from "../spaces/vm";
import { ResourceRow, SectionHead } from "./MachineResources";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const vmName = (space: Space) => `${space.name} ${space.sandbox === "container" ? "container" : "VM"}`;

/**
 * The open space's VM inside the stats widget: its status, then CPU, memory and disk, live while it runs. The VM's
 * processor and OS are the computer's, so they are not repeated here.
 */
export function SpaceVmSection({ space }: { space: Space }) {
  const vm = useVmLive(space);
  if (space.kind !== "regular") return null;
  const m = vm.metrics;
  const shared = space.sandbox === "container";
  const disk = shared && m?.containerDiskBytes === undefined ? undefined : m;
  const pct = (used: number, total: number) => (total > 0 ? (used / total) * 100 : undefined);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls; this is a labelled group of meters
    <div role="group" aria-label={vmName(space)} className="space-y-2">
      <SectionHead
        glyph={<StatusDot look={VM_DOT[vm.status]} small />}
        name={vmName(space)}
        note={VM_WORD[vm.status]}
      />
      {/* Never a placeholder: the last kept reading, or bars that say unknown until the first one. */}
      {vm.status !== "running" ? null : (
        <>
          <ResourceRow
            icon="cpu"
            label="CPU"
            percent={m?.cpuPercent}
            value={`${m?.cpuCores ?? space.resources.vcpus} vCPU`}
          />
          <ResourceRow
            icon="memory"
            label="Memory"
            percent={m ? pct(m.memoryUsedMiB, m.memoryTotalMiB) : undefined}
            value={
              m
                ? `${formatBytes(m.memoryUsedMiB * MiB)} / ${formatBytes(m.memoryTotalMiB * MiB)}`
                : "Not reported"
            }
          />
          <ResourceRow
            icon="disk"
            label={shared ? "Shared disk" : "Disk"}
            percent={disk ? pct(disk.diskUsedGiB, disk.diskTotalGiB) : undefined}
            value={
              disk
                ? shared
                  ? `${formatBytes(Math.max(0, disk.diskTotalGiB - disk.diskUsedGiB) * GiB)} free`
                  : `${formatBytes(disk.diskUsedGiB * GiB)} / ${formatBytes(disk.diskTotalGiB * GiB)}`
                : "Not reported"
            }
          />
          {m?.workDisk ? (
            <ResourceRow
              icon="disk"
              label="/work"
              percent={pct(m.workDisk.used, m.workDisk.total)}
              value={`${formatBytes(m.workDisk.used)} / ${formatBytes(m.workDisk.total)}`}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

/** The VM's part of the expanded details: what it is given, its base image and where to change it. */
export function SpaceVmDetails({ space }: { space: Space }) {
  const can = useCan(space);
  const capacity = useTool("spaces.capacity", { nodeId: space.homeNodeId, spaceId: space.id });
  if (space.kind !== "regular") return null;
  const storage =
    space.sandbox === "container" ? "Shared disk" : `${formatBytes(space.resources.diskGiB * GiB)} disk`;
  const preset =
    capacity.data?.presets.find(
      (p) =>
        p.vcpus === space.resources.vcpus &&
        p.memoryMiB === space.resources.memoryMiB &&
        p.diskGiB === space.resources.diskGiB,
    )?.label ?? "Custom";
  return (
    <div className="space-y-2 text-micro text-ink-subtle">
      <p className="font-semibold text-ink-muted">{vmName(space)}</p>
      <p>
        {space.resources.capped === false
          ? `Uncapped CPU and memory · ${storage}`
          : `${space.resources.vcpus} vCPU · ${formatBytes(space.resources.memoryMiB * MiB)} · ${storage} · ${preset}`}
      </p>
      <p>Base image {space.imageVersion ?? "not reported"}</p>
      {can("space.resources.set") ? (
        <Link className="text-primary" to={`/spaces/${space.id}/settings/runtime`}>
          Change resources
        </Link>
      ) : null}
    </div>
  );
}
