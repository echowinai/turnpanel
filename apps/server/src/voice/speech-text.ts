/**
 * What gets spoken (voice.md section 5): markdown becomes plain prose, and code, tables and links are
 * summarised instead of read out. Keep speech cursors on visible text.
 */

import { partialTagLength, splitReasoning, withoutQuietMarker } from "@turnpanel/api";

const CLOSE = /<\/think(?::opensource)?>/;
/** A close the shared rules left in place, with everything before it. */
const UNMATCHED_CLOSE = /^[\s\S]*<\/(?:think(?::opensource)?|hidden)>/;

/**
 * What may be said of a finalized reply. Speech is stricter than the chat and drops what it can't place, since
 * audio cannot be recalled.
 */
export function speechDraft(raw: string): string {
  const text = raw.slice(0, raw.length - partialTagLength(raw));
  // Cut off inside a closing tag: what came before it may be reasoning.
  if (raw.startsWith("</", text.length)) return "";
  const visible = splitReasoning(text).visible.replace(UNMATCHED_CLOSE, "");
  // A marker cut off halfway is still a marker.
  return withoutQuietMarker(visible, false).trim();
}

/**
 * What may be said of a reply still being written: nothing until the reasoning that opens it has closed. Before
 * that, a bare closing tag can still turn all of it into reasoning (`splitReasoning`). Afterwards no tag can reach
 * back. Keeps trailing whitespace, so a complete word can leave at once.
 */
export function streamingDraft(raw: string): string {
  const text = raw.slice(0, raw.length - partialTagLength(raw));
  const close = CLOSE.exec(text);
  if (!close || raw.startsWith("</", text.length) || /<\/?hidden>/.test(text)) return "";
  // Text ahead of the first opener is unproven too. Leave that message for its final event.
  if (
    text
      .slice(0, close.index)
      .trimStart()
      .search(/<think(?::opensource)?>/) > 0
  )
    return "";
  const { visible } = splitReasoning(text);
  return UNMATCHED_CLOSE.test(visible) ? "" : withoutQuietMarker(visible, false).trimStart();
}

const ON_SCREEN_CODE = " I've put the code on screen. ";
const ON_SCREEN_TABLE = " There's a table on screen with the details. ";
const ON_SCREEN_LINK = " a link on screen ";

/** Turns a markdown fragment into something a voice can read aloud. */
export function toSpeakable(markdown: string): string {
  let text = markdown;
  text = text.replace(/```[\s\S]*?```/g, ON_SCREEN_CODE);
  // Director links to jobs and files. Speak the button text and leave its routing data on screen.
  text = text.replace(/<\/?(?:action|button)\b[^>]*>/gi, "");
  // A table row is a line with two or more pipes.
  text = text.replace(/(?:^\s*\|.*\|\s*$\n?){2,}/gm, ON_SCREEN_TABLE);
  // Images go, links keep their label.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/https?:\/\/\S+/g, ON_SCREEN_LINK);
  // What is left in square brackets is a citation or source note, shown as a chip and never spoken.
  text = text.replace(/\[[^\]\n]*\]/g, "");
  // Removing things can strand a space before punctuation.
  text = text.replace(/\s+([.,!?;:])/g, "$1");
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/^\s*>\s?/gm, "");
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "");
  text = text.replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "");
  text = text.replace(/`([^`]*)`/g, "$1");
  text = text.replace(/(\*\*\*|\*\*|\*|___|__|_)(?=\S)([\s\S]*?\S)\1/g, "$2");
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Is the full stop at `dot` an abbreviation in front of a number ("Rs. 670", "No. 5") rather than the end
 * of a sentence? A few letters before it and a digit after the space.
 */
const ABBREVIATION_BEFORE_NUMBER = /(?:^|[^\p{L}\p{N}])\p{L}{1,4}$/u;
const isAbbreviationBeforeNumber = (text: string, dot: number): boolean =>
  text[dot] === "." &&
  ABBREVIATION_BEFORE_NUMBER.test(text.slice(Math.max(0, dot - 6), dot)) &&
  /^\s+\d/.test(text.slice(dot + 1));

/** Pieces shorter than this are merged with their neighbour so the voice isn't choppy. */
const MERGE_BELOW_CHARS = 140;

/**
 * Pulls complete sentences out of text that grows (a streaming assistant message), so a reply can be spoken
 * while it is still being written. Call `feed` with the whole text so far; it returns only the sentences
 * completed since the last call. Call `flush` at the end for the unfinished rest. Text inside an unclosed
 * code fence is held back until the fence closes.
 */
export class SentenceStream {
  private consumed = 0;

  feed(fullText: string): string[] {
    const pending = fullText.slice(this.consumed);
    if ((pending.match(/```/g)?.length ?? 0) % 2 === 1) return [];

    let boundary = -1;
    let inFence = false;
    for (let i = 0; i < pending.length; i++) {
      if (pending.startsWith("```", i)) {
        inFence = !inFence;
        i += 2;
        continue;
      }
      if (inFence) continue;
      const ch = pending[i];
      // Whitespace must follow, so "3.5" and a sentence still being typed are not cut.
      if (
        (ch === "." || ch === "!" || ch === "?" || ch === "…") &&
        i + 1 < pending.length &&
        /\s/.test(pending[i + 1] ?? "") &&
        !isAbbreviationBeforeNumber(pending, i)
      ) {
        boundary = i + 1;
      } else if (ch === "\n" && pending[i + 1] === "\n") {
        boundary = i + 2;
      }
    }
    if (boundary < 0) return [];
    this.consumed += boundary;
    return split(pending.slice(0, boundary));
  }

  flush(fullText: string): string[] {
    const rest = fullText.slice(this.consumed);
    this.consumed = fullText.length;
    return split(rest);
  }

  reset(): void {
    this.consumed = 0;
  }
}

/** Cuts after a terminator followed by whitespace and keeps every character ("$2.56 billion" stays whole). */
function split(raw: string): string[] {
  const spoken = toSpeakable(raw);
  if (!spoken) return [];
  const parts: string[] = [];
  let from = 0;
  for (const m of spoken.matchAll(/(?<=[.!?…])\s+/g)) {
    const at = m.index ?? 0;
    if (isAbbreviationBeforeNumber(spoken, at - 1)) continue;
    parts.push(spoken.slice(from, at));
    from = at + m[0].length;
  }
  parts.push(spoken.slice(from));
  const merged: string[] = [];
  for (const part of parts) {
    const p = part.trim();
    if (!p) continue;
    const last = merged[merged.length - 1];
    if (last && last.length + p.length < MERGE_BELOW_CHARS) merged[merged.length - 1] = `${last} ${p}`;
    else merged.push(p);
  }
  return merged;
}

/** Whitespace and edge hygiene for dictated text. The recognisers already case and punctuate. */
export function finaliseDictation(raw: string, opts: { trailingSpace?: boolean } = {}): string {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return opts.trailingSpace ? `${text} ` : text;
}

/** Commit only complete plain words. Once formatting starts, let the normal
 * markdown cleaner handle the remainder when the message is final. */
export class SpokenWords {
  private sent = "";
  private held = false;
  private offset = 0;

  feed(raw: string, final: boolean): string {
    if (final) {
      const clean = toSpeakable(raw);
      // A harness can revise the final message. Never repeat an already spoken prefix.
      if (!clean.startsWith(this.sent)) return "";
      const tail = clean.slice(this.sent.length).trim();
      this.sent = clean;
      this.offset = raw.length;
      this.held = false;
      return tail;
    }
    if (this.held) return "";
    const words = [];
    const from = this.offset;
    for (const match of raw.slice(from).matchAll(/(\S+)\s+/gu)) {
      const word = match[1] ?? "";
      if (!/^[\p{L}\p{N}][\p{L}\p{N}’'.,?!-]*$/u.test(word) || /^\d+[.]$/.test(word)) {
        this.held = true;
        break;
      }
      words.push(word);
      this.offset = from + (match.index ?? 0) + match[0].length;
    }
    const piece = words.join(" ");
    if (piece) this.sent = this.sent ? `${this.sent} ${piece}` : piece;
    return piece;
  }
}
