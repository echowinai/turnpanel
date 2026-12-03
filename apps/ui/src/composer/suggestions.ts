/**
 * Suggested replies (screens.md section 2, "Suggested replies"): what a harness predicts the person might say next
 * once a turn ends (job-events.md `turn.suggestions`). The first is typed into an empty composer as real text,
 * selected so typing replaces it; any others are dropped, and nothing shows outside the field. It never replaces a
 * draft, is never sent without Send, and goes when it goes stale. With the person's preference off it doesn't show.
 */

/** A fresh suggestion for this job, as the transcript keeps it (`Snapshot.suggestions`). */
export interface SuggestionOffer {
  /** Names this suggestion: the turn it follows and its event. */
  key: string;
  items: readonly string[];
}

/** A suggestion that is in the field now, as the harness gave it. */
export interface FilledSuggestion {
  key: string;
  text: string;
}

/** How a fresh suggestion shows: typed into the field, or not at all. */
export type SuggestionShow = "fill" | "none";

/**
 * Whether a suggestion is typed into the composer. Only into a composer that is empty (no text, pastes or files) and
 * whose job has no saved draft, only once per suggestion (a cleared or sent one doesn't come back), and only while
 * the person's preference is on.
 */
export function suggestionShow(o: {
  offer: SuggestionOffer | null | undefined;
  prefill: boolean;
  text: string;
  pastes: number;
  attachments: number;
  /** The job's saved draft holds something. */
  savedDraft: boolean;
  /** This suggestion was filled in or put aside here before. */
  settled: boolean;
}): SuggestionShow {
  if (!o.offer || o.offer.items.length === 0) return "none";
  const empty = o.text.length === 0 && o.pastes === 0 && o.attachments === 0;
  if (!empty || !o.prefill || o.savedDraft || o.settled) return "none";
  return "fill";
}

/**
 * Whether the suggestion in the field went stale and leaves it: the job moved on (another turn, a message, a request),
 * so the offer is gone or another took its place, while the field still holds the suggestion untouched. Once the
 * person edited it, it is their draft and stays.
 */
export function suggestionWentStale(
  filled: FilledSuggestion | null,
  text: string,
  offer: SuggestionOffer | null | undefined,
): boolean {
  return filled !== null && text === filled.text && offer?.key !== filled.key;
}

/** What a screen reader hears, once, when a suggestion is typed into the field. */
export const FILLED_ANNOUNCEMENT = "Suggestion filled in";

/**
 * Suggestions already filled in or put aside, by composer and suggestion, so moving away from a job and back doesn't
 * bring one back. Kept for this page only.
 */
const settled = new Set<string>();
const settledKey = (draftKey: string | undefined, key: string) => `${draftKey ?? ""}|${key}`;

export const isSuggestionSettled = (draftKey: string | undefined, key: string): boolean =>
  settled.has(settledKey(draftKey, key));

export function settleSuggestion(draftKey: string | undefined, key: string): void {
  settled.add(settledKey(draftKey, key));
}

/** Test seam: forget which suggestions were settled. */
export function resetSuggestionsForTests(): void {
  settled.clear();
}
