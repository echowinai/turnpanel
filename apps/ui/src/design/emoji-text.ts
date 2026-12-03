/**
 * Emoji are measured in graphemes, not UTF-16 code units: a family, a flag with tag characters or a skin-toned
 * person is one emoji however many code units it takes. Fixed code-unit caps rejected those.
 */

const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** The user-perceived characters of `text`, in order. */
export function graphemes(text: string): string[] {
  if (segmenter) return Array.from(segmenter.segment(text), (s) => s.segment);
  return Array.from(text);
}

export function graphemeCount(text: string): number {
  return graphemes(text).length;
}

/** What a typed or pasted change leaves in an icon field: the last grapheme, so typing a new one replaces the old. */
export function lastGrapheme(text: string): string {
  return graphemes(text).at(-1) ?? "";
}

const MODIFIER_BASE = /\p{Emoji_Modifier_Base}/u;
const SKIN_MODIFIER = /[\u{1F3FB}-\u{1F3FF}]/gu;

export const SKIN_TONES = [
  { id: "default", label: "Default", modifier: "" },
  { id: "light", label: "Light", modifier: "\u{1F3FB}" },
  { id: "medium-light", label: "Medium light", modifier: "\u{1F3FC}" },
  { id: "medium", label: "Medium", modifier: "\u{1F3FD}" },
  { id: "medium-dark", label: "Medium dark", modifier: "\u{1F3FE}" },
  { id: "dark", label: "Dark", modifier: "\u{1F3FF}" },
] as const;

export type SkinToneId = (typeof SKIN_TONES)[number]["id"];

/** True when the emoji has skin-tone variants. Families have none, though their members are modifier bases. */
export function supportsSkinTone(char: string, name = ""): boolean {
  return !name.startsWith("family") && MODIFIER_BASE.test(char);
}

/** The emoji with every person in it drawn in `modifier` (an empty modifier gives the default). */
export function withSkinTone(char: string, modifier: string, name = ""): string {
  if (!supportsSkinTone(char, name)) return char;
  const bare = char.replace(SKIN_MODIFIER, "");
  if (!modifier) return bare;
  let out = "";
  let afterBase = false;
  for (const cp of bare) {
    // A base's emoji-presentation selector (U+FE0F) gives way to the modifier.
    if (cp === "️" && afterBase) {
      afterBase = false;
      continue;
    }
    out += cp;
    afterBase = MODIFIER_BASE.test(cp);
    if (afterBase) out += modifier;
  }
  return out;
}
