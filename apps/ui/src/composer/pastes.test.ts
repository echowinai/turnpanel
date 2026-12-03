import { describe, expect, it } from "vitest";
import {
  assembleComposerMessage,
  composerHasSendableContent,
  createComposerPaste,
  LARGE_PASTE_CHAR_THRESHOLD,
  LARGE_PASTE_LINE_THRESHOLD,
  messagePastesFrom,
  nextPasteLabelIndex,
  pasteBlockLabel,
  pastePreview,
  pasteSizeLabel,
  removeComposerPaste,
  shouldCompactPaste,
} from "./pastes";

describe("compact pastes", () => {
  it("compacts a paste past either threshold and leaves a short one inline", () => {
    expect(shouldCompactPaste("")).toBe(false);
    expect(shouldCompactPaste("a short line")).toBe(false);
    expect(shouldCompactPaste("x".repeat(LARGE_PASTE_CHAR_THRESHOLD))).toBe(true);
    expect(
      shouldCompactPaste(Array.from({ length: LARGE_PASTE_LINE_THRESHOLD }, () => "ok").join("\n")),
    ).toBe(true);
    expect(
      shouldCompactPaste(Array.from({ length: LARGE_PASTE_LINE_THRESHOLD - 1 }, () => "ok").join("\n")),
    ).toBe(false);
  });

  it("numbers blocks from one and past the highest, and removes by id", () => {
    const a = createComposerPaste({ text: "a" });
    const b = createComposerPaste({ text: "b", existing: [a] });
    expect([a.labelIndex, b.labelIndex]).toEqual([1, 2]);
    expect(nextPasteLabelIndex([b])).toBe(3);
    expect(pasteBlockLabel(b)).toBe("Pasted text 2");
    expect(removeComposerPaste({ pastes: [a, b], id: a.id })).toEqual([b]);
  });

  it("previews the first non-empty line and sizes the block", () => {
    expect(pastePreview("\n\n  first line  \nsecond")).toBe("first line");
    expect(pastePreview("x".repeat(100), 10)).toHaveLength(10);
    expect(pasteSizeLabel("one")).toBe("3 chars");
    expect(pasteSizeLabel("a\nb\nc")).toBe("5 chars · 3 lines");
  });

  it("assembles the typed text and the blocks, in full, into one message", () => {
    const one = [{ id: "1", text: "body", labelIndex: 1 }];
    expect(assembleComposerMessage({ input: "  hi  ", pastes: [] })).toBe("hi");
    expect(assembleComposerMessage({ input: "hi", pastes: one })).toBe("hi\n\n[Pasted text]\nbody");
    expect(assembleComposerMessage({ input: "", pastes: one })).toBe("[Pasted text]\nbody");
    const two = [...one, { id: "2", text: "more", labelIndex: 2 }];
    expect(assembleComposerMessage({ input: "x", pastes: two })).toBe(
      "x\n\n[Pasted text 1]\nbody\n\n[Pasted text 2]\nmore",
    );
  });

  it("counts a paste alone as something to send, and strips the clock off the block shape", () => {
    const p = createComposerPaste({ text: "t" });
    expect(composerHasSendableContent({ input: "  ", pastes: [] })).toBe(false);
    expect(composerHasSendableContent({ input: "  ", pastes: [p] })).toBe(true);
    expect(messagePastesFrom([p])[0]).toEqual({ id: p.id, text: "t", labelIndex: 1 });
  });
});
