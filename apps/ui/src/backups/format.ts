import { formatBytes, formatDate, pluralise } from "../design/format";
import type { BackupRun, Retention, RunProgress, Schedule, Scope } from "./types";

/** "Every day at 02:30", "Every hour", "Every 3 hours". */
export function scheduleWords(schedule: Schedule): string {
  if (schedule.kind === "daily") return `Every day at ${schedule.at}`;
  return schedule.every === 1 ? "Every hour" : `Every ${schedule.every} hours`;
}

/** "Keeps 14 daily, 8 weekly", or "Keeps every restore point" when nothing is set. */
export function retentionWords(r: Retention): string {
  const parts = [
    r.daily ? `${r.daily} daily` : null,
    r.weekly ? `${r.weekly} weekly` : null,
    r.monthly ? `${r.monthly} monthly` : null,
  ].filter(Boolean);
  return parts.length ? `Keeps ${parts.join(", ")}` : "Keeps every restore point";
}

export function scopeWords(scope: Scope, names: ReadonlyMap<string, string>): string {
  if (scope.spaces === "all") return "All spaces";
  if (scope.spaces.length === 0) return "No spaces";
  const listed = scope.spaces.map((id) => names.get(id) ?? id);
  return listed.length <= 2
    ? listed.join(" and ")
    : `${listed.slice(0, 2).join(", ")} and ${listed.length - 2} more`;
}

/** The spaces a restore point holds, short: "Marketing and Field notes", "Marketing, Lab and 3 more". */
export function spacesWords(spaces: readonly { name: string }[]): string {
  if (spaces.length === 0) return "No spaces";
  const names = spaces.map((s) => s.name);
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}

let backupClockFmt: Intl.DateTimeFormat | undefined;
const getBackupClockFmt = () =>
  (backupClockFmt ??= new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }));

/** The clock time of a moment, as a readout: "02:31". */
export function clock(iso: string): string {
  return getBackupClockFmt().format(new Date(iso));
}

/** The words of the banner a restored organization shows (section 7.4). */
export const restoredWords = (at: string) =>
  `Restored from the backup of ${formatDate(at)}. Start jobs and automations when you're ready.`;

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** "Today", "Yesterday", or the date. */
export function dayLabel(iso: string, now: number = Date.now()): string {
  const d = new Date(iso);
  const today = new Date(now);
  const yesterday = new Date(now - 86_400_000);
  if (dayKey(d) === dayKey(today)) return "Today";
  if (dayKey(d) === dayKey(yesterday)) return "Yesterday";
  return formatDate(iso);
}

/** Items with an `at`, grouped by the viewer's local day, newest first as they come. */
export function groupByDay<T extends { at: string }>(
  items: readonly T[],
): { key: string; label: string; items: T[] }[] {
  const out: { key: string; label: string; items: T[] }[] = [];
  for (const item of items) {
    const key = dayKey(new Date(item.at));
    const last = out[out.length - 1];
    if (last && last.key === key) last.items.push(item);
    else out.push({ key, label: dayLabel(item.at), items: [item] });
  }
  return out;
}

/** "about 2 minutes left", "less than a minute left". */
export function etaWords(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds)) return null;
  if (seconds < 60) return "less than a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${pluralise(minutes, "minute")} left`;
  return `about ${pluralise(Math.round(minutes / 60), "hour")} left`;
}

/** "1,500 of 4,000 files, 150 MB of 400 MB, about 2 minutes left". */
export function progressWords(
  p: Pick<RunProgress, "filesDone" | "filesTotal" | "bytesDone" | "bytesTotal"> & {
    etaSeconds?: number | null;
  },
): string {
  const n = (x: number) => x.toLocaleString();
  const files = p.filesTotal
    ? `${n(p.filesDone)} of ${n(p.filesTotal)} files`
    : `${n(p.filesDone)} ${p.filesDone === 1 ? "file" : "files"}`;
  // Nothing about bytes while none are counted (a restore counts items).
  const bytes = p.bytesTotal
    ? `${formatBytes(p.bytesDone)} of ${formatBytes(p.bytesTotal)}`
    : p.bytesDone > 0
      ? formatBytes(p.bytesDone)
      : null;
  const eta = etaWords(p.etaSeconds ?? null);
  return [files, bytes, eta].filter(Boolean).join(", ");
}

export const isActive = (run: Pick<BackupRun, "state">) => run.state === "running" || run.state === "queued";

/** The name a restored-as-new space gets (section 7.3): "Marketing (12 Nov 2026)". */
export function restoredName(name: string, at: string): string {
  return `${name} (${formatDate(at)})`;
}

export const baseName = (path: string) => path.split("/").filter(Boolean).pop() ?? path;
export const parentOf = (path: string) => path.replace(/\/+$/, "").replace(/\/[^/]+$/, "") || "/";
export const joinPath = (dir: string, name: string) => `${dir.replace(/\/+$/, "")}/${name}`;
