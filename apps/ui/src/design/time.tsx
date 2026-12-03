import { formatDate, formatDateTime, relativeTime } from "./format";

const WEEK = 7 * 86_400_000;

/**
 * Every timestamp in a list or row, in one format: "5 hours ago" for the last week, then a date. The exact
 * local time is the tooltip. Mono, because it is a readout.
 */
export function Time({ iso, className = "" }: { iso: string | null | undefined; className?: string }) {
  if (!iso) return <span className={`font-mono text-micro text-ink-subtle ${className}`}>never</span>;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const recent = Math.abs(Date.now() - at.getTime()) < WEEK;
  return (
    <time
      dateTime={iso}
      title={formatDateTime(at)}
      className={`whitespace-nowrap font-mono text-micro text-ink-subtle ${className}`}
    >
      {recent ? relativeTime(iso) : formatDate(at)}
    </time>
  );
}
