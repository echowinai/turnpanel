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

function Allowance({ status }: { status: DirectorStatus }) {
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
    <span className="flex flex-wrap gap-x-2">
      <span>
        {account.label}
        {account.stale ? " (last known)" : ""}
      </span>
      {windows}
    </span>
  );
}

export function DirectorUsage({ status }: { status: DirectorStatus }) {
  const { usage, budget, spaceId } = status;
  if (!usage || !spaceId) return null;
  return (
    <div className="flex w-full min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-micro tabular-nums text-ink-subtle">
      <Link
        to={`/usage?space=${encodeURIComponent(spaceId)}`}
        className="hover:underline"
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
