import type { DirectorStatus } from "@turnpanel/api";
import { Link } from "react-router";
import { useTool } from "../api/hooks";
import { formatTokens } from "../design/format";
import { money } from "../usage/model";
import { useDirector } from "./useDirector";

function Totals({ usage, exact = false }: { usage: NonNullable<DirectorStatus["usage"]>; exact?: boolean }) {
  const count = (n: number) => (exact ? n.toLocaleString() : formatTokens(n));
  return (
    <>
      <span className="font-medium text-ink-muted">{count(usage.totalTokens)} tokens total</span>
      <span> · {count(usage.monthTokens)} this month</span>
      {usage.partial && (
        <span title="Some turns have missing usage or history is still loading."> · Partial</span>
      )}
    </>
  );
}

function Allowance({ status, stacked = false }: { status: DirectorStatus; stacked?: boolean }) {
  const usage = useTool(
    "harnesses.usage",
    { stale: true },
    {
      space: status.spaceId,
      enabled: !!status.spaceId,
      staleTime: 60_000,
      refetchInterval: 300_000,
      retry: false,
    },
  );
  const account = usage.data?.items.find((item) => item.harness === status.harness);
  if (!account) return null;
  const windows = account.windows.flatMap((w) => {
    const left = w.remainingPercent ?? (w.usedPercent === null ? null : 100 - w.usedPercent);
    if (left === null || (w.resetsAt && Date.parse(w.resetsAt) <= Date.now())) return [];
    return [
      <span key={w.id} title={w.resetsAt ? `Resets ${new Date(w.resetsAt).toLocaleString()}` : undefined}>
        {w.label} {Math.round(left)}% left
      </span>,
    ];
  });
  if (!windows.length) return null;
  return (
    <span className={`flex flex-wrap gap-x-2 gap-y-0.5 ${stacked ? "text-micro text-ink-subtle" : ""}`}>
      <span>
        {account.label}
        {account.stale ? " (last known)" : ""}
      </span>
      {windows}
    </span>
  );
}

/** Inline usage strip used when Director is rendered without the shell left panel. */
export function DirectorUsage({ status }: { status: DirectorStatus }) {
  const { usage, budget, spaceId } = status;
  if (!usage || !spaceId) return null;
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-x-4 gap-y-1 font-mono text-micro tabular-nums text-ink-subtle">
      <Link
        to={`/usage?space=${encodeURIComponent(spaceId)}`}
        className="hover:text-ink"
        title={`${usage.totalTokens.toLocaleString()} reported tokens across Director chats, excluding delegated jobs. Open usage observability.`}
      >
        <Totals usage={usage} />
      </Link>
      <Allowance status={status} />
      <Link
        to="/settings/director"
        className="hover:text-ink sm:ml-auto"
        title="Monthly API estimate including delegated jobs on this node. Actual billing may differ."
      >
        {budget.capUsd === null
          ? "No monthly budget cap"
          : `${money(budget.spentUsd)} / ${money(budget.capUsd)} monthly · API estimate`}
      </Link>
    </div>
  );
}

/** Compact vitals block resting at the bottom of the Director navigation panel. */
export function DirectorUsageCompact({
  status,
  onNavigate,
}: {
  status: DirectorStatus;
  onNavigate?: (() => void) | undefined;
}) {
  const { usage, budget, spaceId } = status;
  if (!usage || !spaceId) return null;
  const pct =
    budget.capUsd !== null && budget.capUsd > 0
      ? Math.min(100, Math.round((budget.spentUsd / budget.capUsd) * 100))
      : null;
  const barTone =
    pct !== null && pct >= 100 ? "bg-error" : pct !== null && pct >= 80 ? "bg-warning" : "bg-accent";

  return (
    <div className="mt-2 flex flex-col gap-1.5 rounded-md bg-well p-2.5 font-mono text-micro tabular-nums text-ink-subtle">
      <Link
        to={`/usage?space=${encodeURIComponent(spaceId)}`}
        onClick={onNavigate}
        className="leading-snug hover:text-ink"
        title={`${usage.totalTokens.toLocaleString()} reported tokens across Director chats, excluding delegated jobs. Open usage observability.`}
      >
        <Totals usage={usage} />
      </Link>
      <Allowance status={status} stacked />
      <Link
        to="/settings/director"
        onClick={onNavigate}
        className="flex flex-col gap-1 hover:text-ink"
        title="Monthly API estimate including delegated jobs on this node. Actual billing may differ."
      >
        <span>
          {budget.capUsd === null
            ? `${money(budget.spentUsd)} this month`
            : `${money(budget.spentUsd)} / ${money(budget.capUsd)} monthly`}
        </span>
        {pct !== null ? (
          <span aria-hidden="true" className="block h-1 w-full overflow-hidden rounded-full bg-line">
            <span className={`block h-full rounded-full ${barTone}`} style={{ width: `${pct}%` }} />
          </span>
        ) : null}
      </Link>
    </div>
  );
}

export function DirectorUsageSummary({
  filter,
  onFilter,
}: {
  filter?: string | undefined;
  onFilter: (id: string) => void;
}) {
  const status = useDirector().data;
  if (!status?.available || !status.usage || !status.spaceId) return null;
  const id = status.spaceId;
  const active = filter === id;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md bg-well px-3 py-2 text-ui tabular-nums text-ink-subtle">
      <Link to="/director" className="font-medium text-ink hover:underline">
        {status.name}
      </Link>
      <span>
        <Totals usage={status.usage} exact />
      </span>
      <span className="text-micro">Across chats through now, excluding delegated jobs</span>
      <button type="button" className="link sm:ml-auto" onClick={() => onFilter(active ? "" : id)}>
        {active ? "Show all spaces" : "Filter to Director"}
      </button>
    </div>
  );
}
