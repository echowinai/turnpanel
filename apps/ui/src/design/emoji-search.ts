import { EMOJI_GROUPS, type EmojiEntry } from "./emoji-data";
import { EMOJI_KEYWORDS } from "./emoji-keywords";

const preferred: Readonly<Record<string, string>> = { screen: "🖥️", display: "🖥️" };

const aliases: Readonly<Record<string, string>> = {
  "🖥️": "screen display pc",
  "💻": "screen display notebook coding programming",
  "📺": "screen display",
  "📱": "screen smartphone iphone",
  "🧑‍💻": "code coding programming programmer",
  "🤖": "ai bot automation",
  "🌐": "web internet browser",
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const index = EMOJI_GROUPS.flatMap((group) =>
  group.emojis.map((entry) => {
    const [char, label] = entry;
    const name = normalize(label);
    const keywords = normalize(`${aliases[char] ?? ""} ${EMOJI_KEYWORDS[char] ?? ""}`);
    return { entry, name, words: name.split(" "), tags: keywords.split(" ") };
  }),
);

export function searchEmoji(query: string): EmojiEntry[] {
  const phrase = normalize(query);
  const terms = phrase.split(" ");
  const hits: { entry: EmojiEntry; rank: number }[] = [];
  for (const { entry, name, words, tags } of index) {
    if (entry[0] === query || preferred[phrase] === entry[0] || (phrase && phrase === name)) {
      hits.push({ entry, rank: 0 });
      continue;
    }
    if (!phrase) continue;
    let rank = 1;
    for (const term of terms) {
      if (words.includes(term)) continue;
      if (tags.includes(term)) rank = Math.max(rank, 2);
      else if (words.some((word) => word.startsWith(term))) rank = Math.max(rank, 3);
      else if (term.length >= 2 && tags.some((tag) => tag.startsWith(term))) rank = Math.max(rank, 4);
      else if (name.includes(term)) rank = 5;
      else {
        rank = Infinity;
        break;
      }
    }
    if (Number.isFinite(rank)) hits.push({ entry, rank });
  }
  return hits.sort((a, b) => a.rank - b.rank).map((hit) => hit.entry);
}
