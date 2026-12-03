/**
 * Formatters for the job row's hover readout (v1's chat-hover-stats.ts). Pure, so the wording stays consistent
 * and testable.
 */

/** A multi-unit age such as "5d 12h", "3h 20m", "12m" or "just now": the largest two units. */
export function formatOpenDuration(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (typeof iso !== "string" || !iso) return "-";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "-";
  const ms = Math.max(0, nowMs - then);
  if (ms < 60_000) return "just now";
  const totalMin = Math.floor(ms / 60_000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const minutes = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

/** A compact relative label for last activity: "2h ago", "3d ago". */
export function formatLastActive(iso: string | null | undefined, nowMs: number = Date.now()): string {
  if (typeof iso !== "string" || !iso) return "-";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "-";
  const s = Math.floor(Math.max(0, nowMs - then) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d ago`;
  return new Date(then).toLocaleDateString();
}

/** Harness ids as people read them. An unknown harness shows its id. */
const HARNESS_NAMES: Record<string, string> = {
  pi: "Pi",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  grok: "Grok Build",
  antigravity: "Antigravity",
};
export const harnessLabel = (harness: string): string => HARNESS_NAMES[harness] ?? harness;
