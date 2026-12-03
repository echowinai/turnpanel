/**
 * Agent-written job titles are shaped as `<emoji> <name>` (v1's chat-title contract). The title bar splits the
 * leading emoji off so it can sit in its own slot.
 */
export interface TitleEmojiParts {
  emoji: string | null;
  label: string;
}

/** Flag regional indicators are Emoji but not Extended_Pictographic in current Unicode data, so accept either. */
const isEmojiGrapheme = (g: string): boolean =>
  /\p{Extended_Pictographic}/u.test(g) ||
  /\p{Regional_Indicator}/u.test(g) ||
  /\p{Emoji_Presentation}/u.test(g) ||
  /\u20E3/.test(g);

function firstGrapheme(text: string): string | null {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const next = new Intl.Segmenter(undefined, { granularity: "grapheme" })
      .segment(text)
      [Symbol.iterator]()
      .next();
    return next.done ? null : next.value.segment;
  }
  const m = text.match(
    /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic})(?:️|‍(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic})️?)*/u,
  );
  return m?.[0] ?? null;
}

/** One emoji grapheme, a space, then a non-empty name; anything else comes back unchanged with no emoji. */
export function splitTitleEmoji(title: string): TitleEmojiParts {
  if (!title) return { emoji: null, label: title };
  const first = firstGrapheme(title);
  if (!first || !isEmojiGrapheme(first)) return { emoji: null, label: title };
  const after = title.slice(first.length);
  if (!after.startsWith(" ")) return { emoji: null, label: title };
  const label = after.slice(1);
  if (!label.trim()) return { emoji: null, label: title };
  return { emoji: first, label };
}
