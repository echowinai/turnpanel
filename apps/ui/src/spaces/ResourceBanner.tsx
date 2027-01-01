import type { Space, SpaceRuntimeEvent } from "@turnpanel/api";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useCan } from "../api/capabilities";
import { useSession } from "../auth/session";
import { Button } from "../design/button";
import { formatBytes } from "../design/format";
import { Callout } from "../design/kit";
import { personKey, usePersisted } from "../shell/persist";
import { useVmLive } from "./vm";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

type Metrics = NonNullable<SpaceRuntimeEvent["metrics"]>;
export type Resource = "memory" | "disk" | "work";
export interface ResourceWarning {
  resource: Resource;
  level: "low" | "critical";
  used: number;
  total: number;
}

/**
 * When a resource warns (screens.md section 2, "Running low"): memory from 90% used and critically from 95%, a disk
 * from 90% and critically from 97%. A warning that is showing stays until use falls 5 points below where it began,
 * so a reading that hovers at the line doesn't make it flicker.
 */
export const THRESHOLDS: Record<Resource, { low: number; critical: number }> = {
  memory: { low: 90, critical: 95 },
  disk: { low: 90, critical: 97 },
  work: { low: 90, critical: 97 },
};
const HYSTERESIS = 5;

function readings(m: Metrics): { resource: Resource; used: number; total: number }[] {
  return [
    { resource: "memory" as const, used: m.memoryUsedMiB * MiB, total: m.memoryTotalMiB * MiB },
    { resource: "disk" as const, used: m.diskUsedGiB * GiB, total: m.diskTotalGiB * GiB },
    ...(m.workDisk ? [{ resource: "work" as const, used: m.workDisk.used, total: m.workDisk.total }] : []),
  ];
}

/** The resources running low in a reading, given which were already warning. */
export function resourceWarnings(m: Metrics | undefined, showing: ReadonlySet<Resource>): ResourceWarning[] {
  if (!m) return [];
  const out: ResourceWarning[] = [];
  for (const r of readings(m)) {
    if (!(r.total > 0)) continue;
    const pct = (r.used / r.total) * 100;
    const t = THRESHOLDS[r.resource];
    const on = pct >= t.low || (showing.has(r.resource) && pct >= t.low - HYSTERESIS);
    if (on) out.push({ ...r, level: pct >= t.critical ? "critical" : "low" });
  }
  return out;
}

/**
 * Programs the space's kernel stopped for want of memory that this person hasn't seen yet. The count is since the
 * space started, so one lower than what they saw means it started again since, and every kill in it is new.
 */
export function newOomKills(kills: number | undefined, seen: number): number {
  if (kills === undefined) return 0;
  return kills < seen ? kills : kills - seen;
}

const NAMES: Record<Resource, string> = { memory: "Memory", disk: "Disk", work: "The /work disk" };

function text(w: ResourceWarning, machine: string, canResize: boolean): { title: string; body: string } {
  const amount = `${formatBytes(w.used)} of ${formatBytes(w.total)} in use`;
  if (machine === "container" && w.resource === "disk") {
    return {
      title: `Shared disk is ${w.level === "critical" ? "nearly full" : "running low"} (${formatBytes(Math.max(0, w.total - w.used))} free)`,
      body: "All spaces on this node share its disk. Free space on the node or expand its storage to keep jobs running.",
    };
  }
  const title = `${NAMES[w.resource]} is ${w.level === "critical" ? "nearly full" : "running low"} (${amount})`;
  if (w.resource === "memory")
    return {
      title,
      body: `When the ${machine} runs out, it stops the largest program, often a job's agent, and that job's turn fails. Stop jobs and servers you don't need${canResize ? ", or give the space more memory" : ", or ask a space admin for more memory"}.`,
    };
  return {
    title,
    body: `When it's full, writes fail and jobs can stop working. Delete files you don't need${canResize ? ", or give the space a bigger disk" : ", or ask a space admin for a bigger disk"}.`,
  };
}

/**
 * Says when the space's VM or container is running low on memory or disk (screens.md section 2, "Running low"), from
 * the readings its agent sends every 5 seconds. A person can dismiss a warning; it comes back if it gets critical, or
 * if it clears and comes back.
 */
export function ResourceBanner({ space }: { space: Space }) {
  const vm = useVmLive(space);
  const can = useCan(space);
  const me = useSession().data;
  const [oomSeen, setOomSeen] = usePersisted<number>(personKey(me?.id ?? "anyone", `oomSeen.${space.id}`), 0);
  const kills = vm.metrics?.oomKills;
  const unseenKills = newOomKills(kills, oomSeen);
  const showing = useRef<Set<Resource>>(new Set());
  // Older nodes compare the folder with an unenforced size. Only alert on filesystem readings.
  const warnings = resourceWarnings(vm.metrics, showing.current).filter(
    (w) =>
      w.resource !== "disk" || space.sandbox !== "container" || vm.metrics?.containerDiskBytes !== undefined,
  );
  const [dismissed, setDismissed] = useState<Map<Resource, ResourceWarning["level"]>>(new Map());
  const key = warnings.map((w) => `${w.resource}:${w.level}`).join(",");
  useEffect(() => {
    const now = new Set(key ? key.split(",").map((k) => k.split(":")[0] as Resource) : []);
    showing.current = now;
    // A dismissal lasts while the warning does, and only at the level it was dismissed at.
    setDismissed((d) => {
      let changed = false;
      const next = new Map(d);
      for (const [r, level] of d) {
        const current = key
          .split(",")
          .find((k) => k.startsWith(`${r}:`))
          ?.split(":")[1];
        if (!current || (level === "low" && current === "critical")) {
          next.delete(r);
          changed = true;
        }
      }
      return changed ? next : d;
    });
  }, [key]);
  if (space.kind !== "regular") return null;
  const shown = warnings.filter((w) => dismissed.get(w.resource) !== w.level);
  if (shown.length === 0 && unseenKills === 0) return null;
  const machine = space.sandbox === "container" ? "container" : "VM";
  const canResize = can("space.resources.set");
  const resize = canResize ? (
    <Link className="text-ui font-medium text-primary" to={`/spaces/${space.id}/settings/runtime`}>
      Change resources
    </Link>
  ) : null;
  return (
    <div className="flex flex-col gap-2 px-4 pt-4 sm:px-6">
      {unseenKills > 0 ? (
        <Callout tone="danger" role="alert" title="The space ran out of memory">
          <span className="flex flex-col gap-2">
            <span>
              {`The ${machine} stopped ${unseenKills === 1 ? "a program" : `${unseenKills} programs`} to free memory. A job whose agent was stopped fails its turn; send it a message to continue. Stop jobs and servers you don't need${canResize ? ", or give the space more memory" : ", or ask a space admin for more memory"}.`}
            </span>
            <span className="flex flex-wrap items-center gap-3">
              {resize}
              <Button size="sm" variant="ghost" onClick={() => setOomSeen(kills ?? 0)}>
                Dismiss
              </Button>
            </span>
          </span>
        </Callout>
      ) : null}
      {shown.map((w) => {
        const t = text(w, machine, canResize);
        return (
          <Callout
            key={w.resource}
            tone={w.level === "critical" ? "danger" : "warning"}
            role={w.level === "critical" ? "alert" : "status"}
            title={t.title}
          >
            <span className="flex flex-col gap-2">
              <span>{t.body}</span>
              <span className="flex flex-wrap items-center gap-3">
                {machine === "container" && w.resource === "disk" ? null : resize}
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setDismissed((d) => new Map(d).set(w.resource, w.level))}
                >
                  Dismiss
                </Button>
              </span>
            </span>
          </Callout>
        );
      })}
    </div>
  );
}
