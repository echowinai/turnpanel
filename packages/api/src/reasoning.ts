/**
 * Reasoning written inline in a model's reply (job-events.md, "Reasoning in message text").
 *
 * Models served without a reasoning parser (Qwen and DeepSeek families on a local server, some hosted routes) put
 * their thinking in the reply itself, between `<think>` and `</think>` (Hy3 writes `<think:opensource>`). This
 * splits a reply into its reasoning blocks and the text a person should read. The server uses it when it records a
 * harness's `message.assistant` and when it imports v1 conversations; the job view uses it for events recorded
 * before that, and for text still streaming. Ported from v1's message-segments.
 *
 * Offsets (`at`) are on the raw text, so callers can order blocks against other offsets in the same text.
 */

export interface TextSpan {
  text: string;
  at: number;
}

export interface SplitReasoning {
  /** Reasoning blocks that closed, in order. Empty ones (a hollow pre-fill) are dropped. */
  closed: TextSpan[];
  /** An opened block that hasn't closed yet: the model is still reasoning. */
  live: TextSpan | null;
  /** The text to show, every visible segment joined. */
  visible: string;
  /** The visible text in stream order, split at each breakpoint. Whitespace-only pieces are dropped. */
  visibleSegments: TextSpan[];
}

const OPEN_TAGS = ["<think>", "<think:opensource>"] as const;
const CLOSE_TAGS = ["</think>", "</think:opensource>"] as const;
const HIDDEN_TAG = /<(\/?)hidden>/g;

/**
 * `<hidden>...</hidden>` spans (a discarded generation v1 kept for its offsets), depth-aware so nested pairs close
 * together. An unclosed `<hidden>` hides through the end.
 */
export function findHiddenSpans(content: string): [number, number][] {
  const spans: [number, number][] = [];
  let depth = 0;
  let start = -1;
  for (const m of content.matchAll(HIDDEN_TAG)) {
    const idx = m.index ?? 0;
    if (m[1] !== "/") {
      if (depth === 0) start = idx;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        spans.push([start, idx + m[0].length]);
        start = -1;
      }
    }
  }
  if (depth > 0 && start !== -1) spans.push([start, content.length]);
  return spans;
}

function sliceSkipping(content: string, from: number, to: number, skip: [number, number][]): string {
  let out = "";
  let p = from;
  while (p < to) {
    const inside = skip.find(([s, e]) => p >= s && p < e);
    if (inside) {
      p = inside[1];
      continue;
    }
    const next = skip.find(([s]) => s > p && s < to);
    const end = next ? next[0] : to;
    out += content.slice(p, end);
    p = end;
  }
  return out;
}

/**
 * Splits a reply into reasoning and visible text.
 *
 * - Completed blocks become `closed`; an unclosed tail becomes `live`.
 * - A bare close before any opener closes a block that started at offset 0: DeepSeek-family templates open the
 *   block inside the prompt, so the reply starts mid-reasoning. After a model-step boundary (a `breakpoint`, such
 *   as where a tool call fired), the same holds from that boundary. A later unmatched close stays visible.
 * - `<hidden>` spans are left out entirely, even a block inside one.
 * - `breakpoints` also split the visible text, so a caller can interleave it with what happened at those offsets.
 */
export function splitReasoning(content: string, breakpoints: readonly number[] = []): SplitReasoning {
  const hidden = findHiddenSpans(content);
  const insideHidden = (i: number) => hidden.some(([s, e]) => i >= s && i < e);
  const closed: TextSpan[] = [];
  const visibleSegments: TextSpan[] = [];
  let live: TextSpan | null = null;
  let cursor = 0;

  /** The first of `tags` at or after `from` outside a hidden span. */
  const findTag = (tags: readonly string[], from: number): { at: number; length: number } | null => {
    let best: { at: number; length: number } | null = null;
    for (const tag of tags) {
      let i = content.indexOf(tag, from);
      while (i !== -1 && insideHidden(i)) i = content.indexOf(tag, i + 1);
      if (i !== -1 && (!best || i < best.at)) best = { at: i, length: tag.length };
    }
    return best;
  };

  const cuts = [...new Set([0, ...breakpoints])].sort((a, b) => a - b);
  const pushVisible = (from: number, to: number) => {
    let p = from;
    for (const cut of cuts) {
      if (cut <= p || cut >= to) continue;
      const text = sliceSkipping(content, p, cut, hidden);
      if (text.trim()) visibleSegments.push({ text, at: p });
      p = cut;
    }
    const text = sliceSkipping(content, p, to, hidden);
    if (text.trim()) visibleSegments.push({ text, at: p });
  };

  while (cursor < content.length) {
    const inHidden = hidden.find(([s, e]) => cursor >= s && cursor < e);
    if (inHidden) {
      cursor = inHidden[1];
      continue;
    }
    const open = findTag(OPEN_TAGS, cursor);
    const bareClose = findTag(CLOSE_TAGS, cursor);

    if (bareClose && (!open || bareClose.at < open.at)) {
      // The implicit block starts at 0 for the first step, else at the latest step boundary before the close.
      let implicitAt = cursor === 0 ? 0 : -1;
      if (cursor !== 0) {
        for (const cut of cuts) {
          if (cut < cursor) continue;
          if (cut > bareClose.at) break;
          implicitAt = cut;
        }
      }
      if (implicitAt !== -1) {
        if (implicitAt > cursor) pushVisible(cursor, implicitAt);
        const inner = sliceSkipping(content, implicitAt, bareClose.at, hidden);
        if (inner.trim()) closed.push({ text: inner, at: implicitAt });
        cursor = bareClose.at + bareClose.length;
        continue;
      }
    }

    if (!open) {
      pushVisible(cursor, content.length);
      break;
    }
    if (open.at > cursor) pushVisible(cursor, open.at);
    const afterOpen = open.at + open.length;
    const close = findTag(CLOSE_TAGS, afterOpen);
    if (!close) {
      live = { text: sliceSkipping(content, afterOpen, content.length, hidden), at: open.at };
      break;
    }
    // A hollow block ("<think>\n\n</think>", which Qwen templates pre-fill when thinking is off) is dropped.
    const inner = sliceSkipping(content, afterOpen, close.at, hidden);
    if (inner.trim()) closed.push({ text: inner, at: open.at });
    cursor = close.at + close.length;
  }

  return { closed, live, visible: visibleSegments.map((s) => s.text).join(""), visibleSegments };
}

/** Whether text has anything `splitReasoning` would take out. */
export function hasReasoningMarkup(text: string): boolean {
  return /<\/?(?:think(?::opensource)?|hidden)>/.test(text);
}

/** The reply without its reasoning: what a person reads, a search finds and a title is made from. */
export function withoutReasoning(text: string): string {
  if (!hasReasoningMarkup(text)) return text;
  return splitReasoning(text).visible.trim();
}

/**
 * How much of the end of streamed text could be the start of a tag still arriving ("<thi"). Held back while a
 * reply streams, so a tag never flashes as text before it completes.
 */
export function partialTagLength(text: string): number {
  const lt = text.lastIndexOf("<");
  if (lt === -1 || text.length - lt > 20) return 0;
  const tail = text.slice(lt);
  const tags = [...OPEN_TAGS, ...CLOSE_TAGS, "<hidden>", "</hidden>"];
  return tags.some((t) => t.length > tail.length && t.startsWith(tail)) ? tail.length : 0;
}
