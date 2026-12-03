import { randomId } from "../design/random-id";

/**
 * Compact large-text paste handling for the chat composer.
 *
 * Short pastes stay inline in the textarea (browser default). Pastes that
 * cross the centralized size thresholds become ComposerPaste blocks: the
 * composer shows a chip with a short preview; the full text is held until
 * send, then assembled into the user message payload.
 *
 * Threshold and assembly live here so chips, send, and tests agree on one
 * definition of "large".
 *
 * `assembleComposerMessage` is the one writer of the text the harness reads.
 */

/** Cuts to `max` characters with an ellipsis, never through a surrogate pair. */
const clipEnd = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
};

/** Character count at/above which a paste becomes a compact PASTED block. */
export const LARGE_PASTE_CHAR_THRESHOLD = 800;

/**
 * Line count at/above which a paste becomes a compact block even when under
 * the character threshold (e.g. short-line logs or code).
 */
export const LARGE_PASTE_LINE_THRESHOLD = 12;

/** Max characters shown in the chip preview line. */
export const PASTE_PREVIEW_CHAR_LIMIT = 72;

/**
 * One preserved paste as it is SENT and STORED, the shape that rides on
 * a send. Deliberately the composer shape minus `createdAt`:
 * the message's own `createdAt` is when it was sent, and a second clock on
 * the row would only ever disagree with it.
 */
export interface MessagePaste {
  id: string;
  /** Full pasted body, never truncated; included verbatim on send. */
  text: string;
  /** 1-based ordinal for labels ("Pasted text 1"). Stable until removal. */
  labelIndex: number;
}

export interface ComposerPaste extends MessagePaste {
  createdAt: number;
}

/** Count non-empty trailing newline as its own line (split length). */
export const countPasteLines = (text: string): number => {
  if (text.length === 0) return 0;
  return text.split("\n").length;
};

/** True when this clipboard text should be intercepted as a PASTED block. */
export const shouldCompactPaste = (text: string): boolean => {
  if (!text) return false;
  if (text.length >= LARGE_PASTE_CHAR_THRESHOLD) return true;
  return countPasteLines(text) >= LARGE_PASTE_LINE_THRESHOLD;
};

const newPasteId = (): string => randomId();

/** Next free 1-based label index given existing blocks. */
export const nextPasteLabelIndex = (existing: readonly MessagePaste[]): number => {
  if (existing.length === 0) return 1;
  let max = 0;
  for (const p of existing) {
    if (p.labelIndex > max) max = p.labelIndex;
  }
  return max + 1;
};

export const createComposerPaste = ({
  text,
  existing = [],
}: {
  text: string;
  existing?: readonly MessagePaste[];
}): ComposerPaste => ({
  id: newPasteId(),
  text,
  labelIndex: nextPasteLabelIndex(existing),
  createdAt: Date.now(),
});

/** Single-line preview for chips, first non-empty line, truncated. */
export const pastePreview = (text: string, maxChars: number = PASTE_PREVIEW_CHAR_LIMIT): string => {
  const firstLine =
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? text.trim();
  // clipEnd leaves room for the ellipsis and never cuts a surrogate pair in half.
  return clipEnd(firstLine, maxChars);
};

/** Human-readable size for the chip meta (e.g. "1,234 chars · 42 lines"). */
export const pasteSizeLabel = (text: string): string => {
  const chars = text.length;
  const lines = countPasteLines(text);
  const charPart = `${chars.toLocaleString("en-US")} char${chars === 1 ? "" : "s"}`;
  if (lines <= 1) return charPart;
  return `${charPart} · ${lines.toLocaleString("en-US")} lines`;
};

/** Chip title / aria summary, e.g. "Pasted text 2". */
export const pasteBlockLabel = (paste: MessagePaste): string => `Pasted text ${paste.labelIndex}`;

/** The blank line between the typed text and each block. */
const SEPARATOR = "\n\n";

/**
 * The block text for one paste, heading plus verbatim body. A lone paste is
 * unnumbered because "[Pasted text 1]" of one reads like something is missing.
 */
const pasteBlock = (paste: MessagePaste, total: number): string =>
  `${total === 1 ? "[Pasted text]" : `[Pasted text ${paste.labelIndex}]`}\n${paste.text}`;

/** The blocks as they appear at the tail of an assembled message. */
const pasteBlocksText = (pastes: readonly MessagePaste[]): string =>
  pastes.map((p) => pasteBlock(p, pastes.length)).join(SEPARATOR);

/**
 * Merge typed composer text with compact pastes into the string sent to the
 * model. Paste bodies are included in full; typed input keeps outer trim only
 * (matches the composer's submit). Empty typed input with only pastes is fine.
 */
export const assembleComposerMessage = ({
  input,
  pastes,
}: {
  input: string;
  pastes: readonly MessagePaste[];
}): string => {
  const typed = input.trim();
  if (pastes.length === 0) return typed;
  const blocks = pasteBlocksText(pastes);
  return typed ? `${typed}${SEPARATOR}${blocks}` : blocks;
};

/** Composer chips as the shape that travels with the send. */
export const messagePastesFrom = (pastes: readonly ComposerPaste[]): MessagePaste[] =>
  pastes.map((p) => ({ id: p.id, text: p.text, labelIndex: p.labelIndex }));

export const removeComposerPaste = ({
  pastes,
  id,
}: {
  pastes: readonly ComposerPaste[];
  id: string;
}): ComposerPaste[] => pastes.filter((p) => p.id !== id);

/** True when the composer has anything worth sending (typed or pasted). */
export const composerHasSendableContent = ({
  input,
  pastes,
}: {
  input: string;
  pastes: readonly MessagePaste[];
}): boolean => input.trim().length > 0 || pastes.length > 0;
