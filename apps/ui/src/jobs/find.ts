/**
 * Find in the transcript (Mod+F): the text matching behind FindBar.
 *
 * Matches are DOM Ranges painted through the CSS Custom Highlight API, so the transcript React renders is never
 * mutated: no wrapper elements for a stream update to fight with, and selection and copy behave as before.
 * Ported from v1's chat-find.
 */

/** Highlight names; the paint lives in index.css (`::highlight(...)`). */
export const FIND_HIGHLIGHT = "transcript-find";
export const FIND_CURRENT_HIGHLIGHT = "transcript-find-current";

/** Subtrees whose text is not transcript content (buttons, hidden copies). */
const SKIP_SELECTOR = "script, style, button:not([data-tool-label]), [aria-hidden='true'], [data-find-skip]";

/**
 * Every case-insensitive occurrence of `query` in the visible text under `root`, in document order. Matches
 * never span two text nodes, the same trade a browser's own find makes.
 */
export function findTextRanges(root: Node, query: string): Range[] {
  const needle = query.toLocaleLowerCase();
  if (!needle.trim()) return [];
  const doc = root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      // Mounted but not rendered (a collapsed section): a match there could be counted but never shown.
      if (parent.getClientRects().length === 0) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const ranges: Range[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = (node.nodeValue ?? "").toLocaleLowerCase();
    let at = text.indexOf(needle);
    while (at !== -1) {
      const range = doc.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      ranges.push(range);
      at = text.indexOf(needle, at + needle.length);
    }
  }
  return ranges;
}

/** The match index after stepping `delta` from `current`, wrapping. */
export function stepMatchIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return -1;
  if (current < 0) return delta < 0 ? total - 1 : 0;
  return (((current + delta) % total) + total) % total;
}

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

function highlightApi(): { registry: HighlightRegistry; make: (...r: Range[]) => unknown } | null {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  const Ctor = (globalThis as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!css?.highlights || !Ctor) return null;
  return { registry: css.highlights, make: (...r) => new Ctor(...r) };
}

/** Paints all matches, with `current` in the stronger colour. */
export function paintFindHighlights(ranges: Range[], current: number): void {
  const api = highlightApi();
  if (!api) return;
  api.registry.set(FIND_HIGHLIGHT, api.make(...ranges.filter((_, i) => i !== current)));
  const range = ranges[current];
  if (current >= 0 && range) api.registry.set(FIND_CURRENT_HIGHLIGHT, api.make(range));
  else api.registry.delete(FIND_CURRENT_HIGHLIGHT);
}

export function clearFindHighlights(): void {
  const api = highlightApi();
  if (!api) return;
  api.registry.delete(FIND_HIGHLIGHT);
  api.registry.delete(FIND_CURRENT_HIGHLIGHT);
}
