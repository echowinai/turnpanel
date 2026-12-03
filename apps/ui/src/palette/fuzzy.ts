/**
 * Fuzzy subsequence matcher shared by every search surface in the app.
 *
 * Pure and dependency-free, no index build, no async, safe to call from the
 * renderer on every keystroke and from the main process. Scoring follows the
 * well-worn Sublime-style model: a query matches when its characters appear
 * in order (not necessarily adjacent), and the score rewards matches that
 * land on word starts and run consecutively, so "gwy" ranks Gateway above
 * "gallery workspace yield".
 *
 * Matches carry the index ranges they hit so callers can highlight them
 * (see `<Highlight>` in the palette) instead of re-deriving
 * the match a second time with different rules.
 */

export type FuzzyMatch = {
  score: number;
  /** Inclusive-exclusive [start, end) slices of the haystack that matched. */
  ranges: [number, number][];
};

export type FuzzyKey<T> = {
  /**
   * Pulls the searchable string(s) out of an item. Return "" / null to skip.
   *
   * Arrays (e.g. keyword lists) are scored one entry at a time and the best
   * match wins, joining them into one long haystack would drown short exact
   * hits under UNMATCHED_PENALTY.
   */
  get: (item: T) => string | readonly string[] | null | undefined;
  /** Relative importance. A title at 2 outranks a description at 1. */
  weight?: number;
  /** Stable name so callers can tell which field produced the hit. */
  name?: string;
};

/** Score one haystack or the best of several. */
function matchKeyValue(
  query: string,
  value: string | readonly string[] | null | undefined,
): FuzzyMatch | null {
  if (value == null) return null;
  if (typeof value === "string") return fuzzyMatch(query, value);

  let best: FuzzyMatch | null = null;
  for (const part of value) {
    const match = fuzzyMatch(query, part);
    if (match && (!best || match.score > best.score)) best = match;
  }
  return best;
}

export type FuzzyResult<T> = {
  item: T;
  score: number;
  /** Per-key match detail, keyed by `FuzzyKey.name` when provided. */
  matches: Record<string, FuzzyMatch>;
  /** The best-scoring key's match, for the common single-highlight case. */
  best: FuzzyMatch | null;
  bestKey: string | null;
};

// Scoring weights. Tuned so that, for a 2-4 char query, a word-start match
// always beats a mid-word one and a contiguous run always beats a scattered
// subsequence, those two properties are what make short queries feel right.
const SEQUENTIAL_BONUS = 15; // matched char directly after the previous match
const SEPARATOR_BONUS = 18; // matched char follows a separator (_ - space / . :)
const CAMEL_BONUS = 18; // matched char is an uppercase run start (apiKey -> K)
const FIRST_CHAR_BONUS = 20; // matched char is index 0 of the haystack
const LEADING_PENALTY = -5; // per unmatched char before the first match
const MAX_LEADING_PENALTY = -15;
const UNMATCHED_PENALTY = -1; // per unmatched char overall
// Per unmatched char *between* the first and last match. Distinct from
// UNMATCHED_PENALTY (which measures haystack length): this measures scatter,
// so a tight hit inside a long string still scores well. Without it, an
// acronym spread over a long label ("gallery workspace yield" for "gwy")
// out-earns the word users meant ("Gateway") purely on word-start bonuses.
const GAP_PENALTY = -3;
const EXACT_SUBSTRING_BONUS = 40; // whole query appears verbatim
const FULL_EQUAL_BONUS = 60; // haystack is exactly the query

// Recursion guard, the matcher explores alternative placements for each
// query char, which is exponential in the worst case. This cap keeps a
// pathological query (many repeated chars against a long string) bounded;
// hitting it just means we settle for the greedy answer.
const MAX_RECURSION = 12;

const SEPARATORS = new Set([" ", "_", "-", "/", "\\", ".", ":", ",", "(", ")", "[", "]"]);

/** Longest haystack we score. Longer strings are truncated, not skipped. */
const MAX_HAYSTACK = 2048;

function isSeparator(ch: string): boolean {
  return SEPARATORS.has(ch);
}

/**
 * True when `text[i]` starts a camelCase hump. Guards against SCREAMING_CASE
 * scoring every letter as a hump by requiring the previous char be lowercase.
 */
function isCamelStart(text: string, i: number): boolean {
  if (i === 0) return false;
  const prev = text[i - 1] ?? "";
  const cur = text[i] ?? "";
  return (
    prev === prev.toLowerCase() &&
    prev !== prev.toUpperCase() &&
    cur === cur.toUpperCase() &&
    cur !== cur.toLowerCase()
  );
}

function toRanges(indices: number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (const i of indices) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else ranges.push([i, i + 1]);
  }
  return ranges;
}

function scoreIndices(text: string, lower: string, queryLower: string, indices: number[]): number {
  let score = 100;

  const first = indices[0] ?? 0;
  const last = indices[indices.length - 1] ?? 0;
  score += Math.max(MAX_LEADING_PENALTY, first * LEADING_PENALTY);
  score += (text.length - indices.length) * UNMATCHED_PENALTY;
  score += (last - first + 1 - indices.length) * GAP_PENALTY;

  for (let n = 0; n < indices.length; n++) {
    const i = indices[n] ?? 0;
    if (n > 0 && indices[n - 1] === i - 1) score += SEQUENTIAL_BONUS;
    if (i === 0) score += FIRST_CHAR_BONUS;
    else if (isSeparator(text[i - 1] ?? "")) score += SEPARATOR_BONUS;
    else if (isCamelStart(text, i)) score += CAMEL_BONUS;
  }

  if (lower.includes(queryLower)) score += EXACT_SUBSTRING_BONUS;
  if (lower === queryLower) score += FULL_EQUAL_BONUS;

  return score;
}

/**
 * Best-effort optimal placement of `query` inside `text`.
 *
 * Walks the haystack greedily, but at each successful match also explores
 * skipping that position (bounded by MAX_RECURSION) so a later, better-placed
 * occurrence can win, the difference between highlighting the "s" in "css"
 * versus the one starting "settings".
 */
function bestIndices(
  text: string,
  lower: string,
  queryLower: string,
  queryIdx: number,
  textIdx: number,
  budget: { left: number },
): number[] | null {
  if (queryIdx >= queryLower.length) return [];

  for (let i = textIdx; i < lower.length; i++) {
    if (lower[i] !== queryLower[queryIdx]) continue;

    const rest = bestIndices(text, lower, queryLower, queryIdx + 1, i + 1, budget);
    if (!rest) return null;
    const withThis = [i, ...rest];

    if (budget.left > 0) {
      budget.left--;
      const alternative = bestIndices(text, lower, queryLower, queryIdx, i + 1, budget);
      if (
        alternative &&
        scoreIndices(text, lower, queryLower, alternative) > scoreIndices(text, lower, queryLower, withThis)
      ) {
        return alternative;
      }
    }
    return withThis;
  }
  return null;
}

/**
 * Score `query` against `text`. Returns null when the query isn't a
 * subsequence of the text. An empty query matches everything at score 0.
 */
export function fuzzyMatch(query: string, text: string | null | undefined): FuzzyMatch | null {
  const q = query.trim();
  if (!q) return { score: 0, ranges: [] };
  if (!text) return null;

  const haystack = text.length > MAX_HAYSTACK ? text.slice(0, MAX_HAYSTACK) : text;
  if (q.length > haystack.length) return null;

  const lower = haystack.toLowerCase();
  const queryLower = q.toLowerCase();

  const indices = bestIndices(haystack, lower, queryLower, 0, 0, { left: MAX_RECURSION });
  if (!indices || indices.length === 0) return null;

  return {
    score: scoreIndices(haystack, lower, queryLower, indices),
    ranges: toRanges(indices),
  };
}

/** Convenience predicate for call sites that only need yes/no. */
export function fuzzyIncludes(query: string, text: string | null | undefined): boolean {
  return fuzzyMatch(query, text) !== null;
}

export type FuzzySearchOptions<T> = {
  keys: FuzzyKey<T>[];
  /** Drop results scoring below this. Default 0, keep every subsequence hit. */
  threshold?: number;
  limit?: number;
  /**
   * When false, an empty query returns [] instead of every item. Default true
   * (return everything) since most call sites render an unfiltered list.
   */
  emptyReturnsAll?: boolean;
};

/**
 * Rank `items` against `query`. Stable: equal scores keep input order, so a
 * list that was already sorted meaningfully stays that way for empty queries.
 */
export function fuzzySearch<T>(
  items: readonly T[],
  query: string,
  options: FuzzySearchOptions<T>,
): FuzzyResult<T>[] {
  const { keys, threshold = 0, limit, emptyReturnsAll = true } = options;
  const q = query.trim();

  if (!q) {
    if (!emptyReturnsAll) return [];
    const all = items.map(
      (item): FuzzyResult<T> => ({
        item,
        score: 0,
        matches: {},
        best: null,
        bestKey: null,
      }),
    );
    return limit ? all.slice(0, limit) : all;
  }

  const scored: (FuzzyResult<T> & { order: number })[] = [];

  items.forEach((item, order) => {
    const matches: Record<string, FuzzyMatch> = {};
    let total = 0;
    let best: FuzzyMatch | null = null;
    let bestKey: string | null = null;
    let bestWeighted = -Infinity;

    keys.forEach((key, ki) => {
      const name = key.name ?? String(ki);
      const match = matchKeyValue(q, key.get(item));
      if (!match) return;

      const weighted = match.score * (key.weight ?? 1);
      matches[name] = match;
      total += weighted;
      if (weighted > bestWeighted) {
        bestWeighted = weighted;
        best = match;
        bestKey = name;
      }
    });

    if (!best) return;
    if (total < threshold) return;
    scored.push({ item, score: total, matches, best, bestKey, order });
  });

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  const trimmed = limit ? scored.slice(0, limit) : scored;
  return trimmed.map(({ item, score, matches, best, bestKey }) => ({
    item,
    score,
    matches,
    best,
    bestKey,
  }));
}

interface FuzzyIndex {
  lower: string;
  wordStarts: Uint8Array;
}

/** Prepare repeated searches without allocating match ranges for every candidate. */
export function indexFuzzyText(text: string | undefined): FuzzyIndex | undefined {
  if (!text) return;
  const haystack = text.slice(0, MAX_HAYSTACK);
  const wordStarts = new Uint8Array(haystack.length);
  for (let i = 1; i < haystack.length; i++) {
    if (isSeparator(haystack[i - 1] ?? "") || isCamelStart(haystack, i)) wordStarts[i] = 1;
  }
  return { lower: haystack.toLowerCase(), wordStarts };
}

/** Fast subsequence score for a nonempty, lowercase token. The visible rows get full fuzzy highlights. */
export function indexedFuzzyScore(word: string, index: FuzzyIndex | undefined): number {
  if (!index) return -Infinity;
  const { lower, wordStarts } = index;
  const lengthPenalty = Math.min(16, lower.length - word.length);
  let start = lower.indexOf(word);
  if (start === 0) return 170 - lengthPenalty;
  if (start > 0) {
    do {
      if (wordStarts[start]) return 148 - lengthPenalty;
      start = lower.indexOf(word, start + 1);
    } while (start > 0);
    return 118 - lengthPenalty;
  }
  start = lower.indexOf(word[0] ?? "");
  if (start < 0) return -Infinity;
  let end = start;
  for (let i = 1; i < word.length; i++) {
    end = lower.indexOf(word[i] ?? "", end + 1);
    if (end < 0) return -Infinity;
  }
  return 89 - lengthPenalty - Math.min(24, 2 * (end - start + 1 - word.length));
}
