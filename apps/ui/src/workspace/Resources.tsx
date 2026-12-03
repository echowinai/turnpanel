import { useTool } from "../api/hooks";
import type { ToolOutput } from "../api/tools";
import { formatBytes, formatMiB, formatPercent } from "../design/format";
import { Callout, EmptyState, Loaded, Meter, Page } from "../design/kit";
import { StatusDot } from "../design/status-dot";
import { useShellSpaces } from "../shell/context";

type Node = ToolOutput<"resources.get">["nodes"][number];

/** The shared memory budget (VMs and models) as parts of the whole, for the meter and the words beside it. */
export function memoryBudget(m: Node["memory"]) {
  const used = m.hostReserveBytes + m.vmReservedBytes + m.modelsLoadedBytes;
  return { used, total: m.totalBytes, free: Math.max(0, m.totalBytes - used) };
}

function Readout({ label, meter, figure }: { label: string; meter: React.ReactNode; figure: string }) {
  return (
    <div className="grid grid-cols-[4.5rem_1fr_auto] items-center gap-3 sm:grid-cols-[5.5rem_1fr_auto]">
      <span className="text-ui text-ink-muted">{label}</span>
      {meter}
      <span className="w-36 text-right font-mono text-micro text-ink-muted">{figure}</span>
    </div>
  );
}

function SubHead({ children }: { children: string }) {
  return <h3 className="text-ui font-semibold text-ink-subtle">{children}</h3>;
}

function NodeBlock({ node }: { node: Node }) {
  const { spaces } = useShellSpaces();
  const b = memoryBudget(node.memory);
  const spaceName = (id: string) => spaces.find((s) => s.id === id)?.name ?? id;
  const gpu = node.gpu.map((g) => `${g.name}${g.memoryBytes ? ` (${formatBytes(g.memoryBytes)})` : ""}`);
  const showDisk = node.spaces.some((s) => s.diskUsedGiB !== undefined);
  const showCpu = node.spaces.some((s) => s.cpuPercent !== undefined);
  return (
    <section aria-label={node.name} className="flex flex-col gap-5 rounded-md bg-well p-4 sm:p-5">
      <header className="flex items-center gap-3">
        <StatusDot look={node.online ? "ok" : "attention"} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-display text-h3 font-semibold">{node.name}</h2>
          <p className="truncate text-micro text-ink-subtle">
            {node.cpu.model}, {node.cpu.cores} cores{gpu.length ? `, ${gpu.join(", ")}` : ""}
          </p>
        </div>
        <span className="text-ui font-medium text-ink-muted">{node.online ? "Online" : "Offline"}</span>
      </header>

      <div className="flex flex-col gap-3">
        {node.cpu.loadPercent !== undefined ? (
          <Readout
            label="CPU"
            meter={<Meter label={`CPU load on ${node.name}`} value={node.cpu.loadPercent} max={100} />}
            figure={`${Math.round(node.cpu.loadPercent)}% busy`}
          />
        ) : null}
        <Readout
          label="Memory"
          meter={<Meter label={`Shared memory budget on ${node.name}`} value={b.used} max={b.total} />}
          figure={`${formatBytes(b.used)} of ${formatBytes(b.total)}`}
        />
        <p className="font-mono text-micro text-ink-subtle sm:pl-[6.5rem]">
          Host {formatBytes(node.memory.hostReserveBytes)}, spaces {formatBytes(node.memory.vmReservedBytes)},
          models {formatBytes(node.memory.modelsLoadedBytes)}, {formatBytes(node.memory.freeBytes)} free
          {b.total > 0 ? `, ${formatPercent(b.used / b.total)} reserved` : ""}
        </p>
        {node.memory.tight ? (
          <Callout tone="warning" role="status" title="Memory is tight">
            Spaces and loaded models are close to using all of it. Loading another model or starting another
            space may unload something or wait.
          </Callout>
        ) : null}
      </div>

      {node.spaces.length > 0 ? (
        <div className="flex flex-col gap-1">
          <SubHead>What each space reserves</SubHead>
          <table className="w-full text-ui">
            <thead>
              <tr className="text-left text-micro text-ink-subtle">
                <th scope="col" className="py-1 font-normal">
                  Space
                </th>
                <th scope="col" className="py-1 text-right font-normal">
                  Reserved
                </th>
                <th scope="col" className="py-1 text-right font-normal">
                  Used
                </th>
                {showCpu ? (
                  <th scope="col" className="py-1 text-right font-normal max-sm:hidden">
                    CPU
                  </th>
                ) : null}
                {showDisk ? (
                  <th scope="col" className="py-1 text-right font-normal max-sm:hidden">
                    Disk
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {node.spaces.map((s) => (
                <tr key={s.spaceId} className="h-9">
                  <th scope="row" className="truncate py-1 text-left font-normal">
                    {spaceName(s.spaceId)}
                  </th>
                  <td className="text-right font-mono text-micro">{formatMiB(s.reservedMemoryMiB)}</td>
                  <td className="text-right font-mono text-micro">
                    {s.usedMemoryMiB !== undefined ? formatMiB(s.usedMemoryMiB) : "-"}
                  </td>
                  {showCpu ? (
                    <td className="text-right font-mono text-micro max-sm:hidden">
                      {s.cpuPercent !== undefined ? `${Math.round(s.cpuPercent)}%` : "-"}
                    </td>
                  ) : null}
                  {showDisk ? (
                    <td className="text-right font-mono text-micro max-sm:hidden">
                      {s.diskUsedGiB !== undefined ? `${s.diskUsedGiB.toFixed(1)} GB` : "-"}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {node.loadedModels.length > 0 ? (
        <div className="flex flex-col gap-1">
          <SubHead>Models in memory</SubHead>
          <ul>
            {node.loadedModels.map((m) => (
              <li key={m.id} className="flex h-9 items-center justify-between gap-3 text-ui">
                <span className="truncate" title={m.id}>
                  {m.id}
                  {m.keepLoaded ? <span className="text-ink-subtle">, kept loaded</span> : null}
                </span>
                <span className="font-mono text-micro">{formatBytes(m.bytes)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function ResourcesSkeleton() {
  return (
    <div
      aria-busy="true"
      role="status"
      aria-label="Loading resources"
      className="flex flex-col gap-5 rounded-md bg-well p-4 sm:p-5"
    >
      <div className="flex items-center gap-3">
        <span className="skeleton size-3 rounded-full" />
        <div className="flex flex-1 flex-col gap-1.5">
          <span className="skeleton h-5 w-40" />
          <span className="skeleton h-3 w-64" />
        </div>
      </div>
      {[0, 1].map((i) => (
        <div key={i} className="grid grid-cols-[5.5rem_1fr_7rem] items-center gap-3">
          <span className="skeleton h-3.5 w-12" />
          <span className="skeleton h-2 w-full" />
          <span className="skeleton h-3 w-full" />
        </div>
      ))}
      {[0, 1, 2].map((i) => (
        <span key={i} className="skeleton h-9 w-full" />
      ))}
    </div>
  );
}

export function ResourcesPage() {
  const resources = useTool("resources.get", {}, { refetchInterval: 15_000 });
  return (
    <Page title="Resources">
      <Loaded
        query={resources}
        label="Loading resources"
        skeleton={<ResourcesSkeleton />}
        isEmpty={(d) => d.nodes.length === 0}
        empty={
          <EmptyState title="No node has reported yet">Nodes appear here once they are running.</EmptyState>
        }
      >
        {(d) => (
          <div className="flex flex-col gap-4">
            {d.nodes.map((n) => (
              <NodeBlock key={n.nodeId} node={n} />
            ))}
          </div>
        )}
      </Loaded>
      <Callout title="Adding a machine">
        Run <code className="font-mono">turnpanel cluster join</code> on the new machine, then{" "}
        <code className="font-mono">turnpanel cluster approve</code> on this one.
      </Callout>
    </Page>
  );
}
