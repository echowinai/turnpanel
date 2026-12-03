import type { ReactNode } from "react";

/** Splits `text` around every case-insensitive occurrence of each word in `query`; the parts to mark are flagged. */
export function matchParts(text: string, query: string): { text: string; hit: boolean }[] {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  if (words.length === 0 || !text) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const marked = new Array<boolean>(text.length).fill(false);
  for (const w of words) {
    for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + w.length)) {
      for (let i = at; i < at + w.length; i++) marked[i] = true;
    }
  }
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = marked[i] === true;
    const last = parts[parts.length - 1];
    if (last && last.hit === hit) last.text += text[i];
    else parts.push({ text: text[i] ?? "", hit });
  }
  return parts;
}

/** Text with the searched words marked (v1's Highlight on its search lists). */
export function Highlight({ text, query }: { text: string; query: string }) {
  const parts = matchParts(text, query);
  if (parts.length === 1 && !parts[0]?.hit) return <>{text}</>;
  let offset = 0;
  return (
    <>
      {parts.map((p) => {
        const key = offset;
        offset += p.text.length;
        return p.hit ? (
          <mark
            key={key}
            className="rounded-xs bg-[color-mix(in_oklab,var(--color-splash)_22%,transparent)] text-inherit"
          >
            {p.text}
          </mark>
        ) : (
          <span key={key}>{p.text}</span>
        );
      })}
    </>
  );
}

/**
 * Text with the characters a fuzzy match hit marked (v1's Highlight on its search lists). `ranges` come from
 * `fuzzyMatch` in palette/fuzzy.ts, so the marks show what earned the score, not a second reading of the query.
 */
export function HighlightRanges({
  text,
  ranges,
}: {
  text: string;
  ranges?: readonly [number, number][] | undefined;
}) {
  if (!ranges || ranges.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) parts.push(text.slice(at, start));
    parts.push(
      <mark
        key={`${start}-${end}`}
        className="rounded-xs bg-[color-mix(in_oklab,var(--color-splash)_22%,transparent)] text-inherit"
      >
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
}
