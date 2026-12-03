import type { preferencesTools } from "@turnpanel/api";
import type { DotLook } from "../design/status-dot";
import { type FuzzyMatch, fuzzyMatch, indexedFuzzyScore, indexFuzzyText } from "./fuzzy";

export type PaletteGroup =
  | "Spaces"
  | "Jobs"
  | "Apps"
  | "Files"
  | "Skills"
  | "Pages"
  | "Actions"
  | "Terminals";

export const IDLE_GROUPS = ["Recent jobs", "Spaces", "Apps", "Actions"] as const;
export type IdleGroup = (typeof IDLE_GROUPS)[number];

const IDLE_LIMIT: Record<IdleGroup, number> = { "Recent jobs": 5, Spaces: 5, Apps: 3, Actions: 6 };
const TYPE_PRIOR: Record<PaletteGroup, number> = {
  Jobs: 8,
  Spaces: 6,
  Apps: 4,
  Actions: 3,
  Pages: 2,
  Skills: 1,
  Terminals: 1,
  Files: 0,
};
export const RESULT_LIMIT = 24;

export interface PaletteItem {
  id: string;
  usage?: preferencesTools.SearchItem;
  pinned?: boolean;
  jobId?: string;
  path?: string;
  group: PaletteGroup;
  label: string;
  /** Quiet text after the label, such as the space a job is in. */
  hint?: string;
  /** Extra words that should match, such as a space's description. */
  keywords?: string;
  /** Where Enter goes. Actions have `run` instead. */
  to?: string;
  run?: () => void;
  /** For Cmd/Ctrl+1..9 and the badge beside a space. */
  shortcut?: string;
  /** Already matched by the server (a search hit), so typing doesn't filter it again. */
  always?: boolean;
  /** A job's state, drawn as the status dot and word at the end of its row. */
  status?: { look: DotLook; label: string };
  /** A short piece of message text around a server match. */
  snippet?: string;
}

export interface PaletteResult {
  item: PaletteItem;
  /** Where the typed text hit the label, for highlighting. */
  label: FuzzyMatch | null;
}

const words = (query: string) => query.split(/\s+/).filter(Boolean);

/** Merge the ranges of several words' matches into one sorted, non-overlapping list. */
function mergeRanges(matches: readonly FuzzyMatch[]): FuzzyMatch {
  const all = matches.flatMap((m) => m.ranges).sort((a, b) => a[0] - b[0]);
  const ranges: [number, number][] = [];
  for (const [start, end] of all) {
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return { score: matches.reduce((n, m) => n + m.score, 0), ranges };
}

export const HALF_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
export const usageKey = ({ type, id, spaceId }: preferencesTools.SearchItem) =>
  JSON.stringify([type, id, spaceId ?? ""]);

export function frecency(history: readonly preferencesTools.SearchOpen[], now: number) {
  const counts = new Map<string, number>();
  for (const event of history) {
    const key = usageKey(event);
    counts.set(key, (counts.get(key) ?? 0) + 2 ** (-Math.max(0, now - event.at) / HALF_LIFE_MS));
  }
  return counts;
}

interface RankingContext {
  spaceId?: string;
  jobId?: string;
  workdir?: string;
  current?: preferencesTools.SearchItem;
}

export function idleGroup(group: PaletteGroup): IdleGroup | undefined {
  if (group === "Jobs") return "Recent jobs";
  if (group === "Spaces" || group === "Apps" || group === "Actions") return group;
  if (group === "Pages") return "Actions";
}

export function createPaletteSearch(
  items: readonly PaletteItem[],
  counts: ReadonlyMap<string, number> = new Map(),
  context: RankingContext = {},
) {
  const current = context.current && usageKey(context.current);
  const indexed = items.map((item, order) => {
    const key = item.usage && usageKey(item.usage);
    const count = key ? (counts.get(key) ?? 0) : 0;
    const related = Boolean(
      (context.jobId && item.jobId === context.jobId) ||
        (context.workdir &&
          item.usage?.spaceId === context.spaceId &&
          item.path?.startsWith(`${context.workdir.replace(/\/$/, "")}/`)),
    );
    const contextScore =
      (context.spaceId && item.usage?.spaceId === context.spaceId ? 14 : 0) +
      (related || (current && key === current) ? 12 : 0) +
      (item.pinned ? 14 : 0) +
      (item.status?.look === "attention" ? 10 : item.status?.look === "running" ? 7 : 0);
    return {
      item,
      order,
      label: indexFuzzyText(item.label),
      hint: indexFuzzyText(item.hint),
      keywords: indexFuzzyText(item.keywords),
      name: item.label.trim().toLowerCase().replace(/\s+/g, " "),
      boost: TYPE_PRIOR[item.group] + Math.min(72, Math.log2(1 + count) * 22) + contextScore,
    };
  });
  const idle = IDLE_GROUPS.flatMap((group) =>
    indexed
      .filter(({ item }) => !item.always && idleGroup(item.group) === group)
      .sort((a, b) => b.boost - a.boost || a.order - b.order)
      .slice(0, IDLE_LIMIT[group])
      .map(({ item }) => ({ item, label: null })),
  );
  let previous = "";
  let candidates = indexed;
  return (query: string): PaletteResult[] => {
    const ws = words(query.toLowerCase());
    const normalized = ws.join(" ");
    if (!normalized) return idle;
    // A prefix extension can only remove matches. Keep the untrimmed pool so
    // candidates below the visible limit can still rise on a longer query.
    const pool = normalized.startsWith(previous) ? candidates : indexed;
    const matched: typeof indexed = [];
    const scored: { item: PaletteItem; score: number; exact: boolean }[] = [];
    const matchWeight = Math.min(2, normalized.length / 3);
    for (const entry of pool) {
      const { item } = entry;
      let score = 0;
      for (const word of ws) {
        const best = Math.max(
          indexedFuzzyScore(word, entry.label) * 2,
          indexedFuzzyScore(word, entry.hint),
          indexedFuzzyScore(word, entry.keywords),
        );
        if (best === -Infinity) {
          score = -Infinity;
          break;
        }
        score += best;
      }
      const local = score !== -Infinity;
      if (!local && !item.always) continue;
      matched.push(entry);
      scored.push({
        item,
        exact: entry.name === normalized,
        score: (local ? score * matchWeight : -300) + entry.boost,
      });
    }
    previous = normalized;
    candidates = matched;
    return scored
      .sort(
        (a, b) =>
          Number(b.exact) - Number(a.exact) ||
          b.score - a.score ||
          (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
      )
      .slice(0, RESULT_LIMIT)
      .map(({ item }) => {
        const matches = ws.flatMap((word) => fuzzyMatch(word, item.label) ?? []);
        const label = matches.length > 1 ? mergeRanges(matches) : (matches[0] ?? null);
        return { item, label };
      });
  };
}

export function filterItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  return createPaletteSearch(items)(query).map((r) => r.item);
}
