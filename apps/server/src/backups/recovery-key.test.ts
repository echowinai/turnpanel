import { describe, expect, it } from "vitest";
import {
  encodeRecoveryKey,
  looksLikeRecoveryKey,
  newRecoveryKey,
  normalizeRecoveryKey,
} from "./recovery-key.js";
import { WORDS } from "./wordlist.js";

describe("recovery keys", () => {
  it("are 24 words of the BIP-39 list that read back to the same key", () => {
    expect(WORDS).toHaveLength(2048);
    const words = newRecoveryKey();
    expect(words.split(" ")).toHaveLength(24);
    expect(words.split(" ").every((w) => WORDS.includes(w))).toBe(true);
    expect(normalizeRecoveryKey(words)).toBe(words);
    expect(looksLikeRecoveryKey(words)).toBe(true);
    expect(looksLikeRecoveryKey("a long repository password")).toBe(false);
  });

  it("encode the BIP-39 test vector of 32 zero bytes", () => {
    expect(encodeRecoveryKey(Buffer.alloc(32))).toBe(`${"abandon ".repeat(23)}art`);
  });

  it("forgive case, spacing and words cut to four letters", () => {
    const words = encodeRecoveryKey(Buffer.alloc(32, 0x7f));
    const typed = words
      .split(" ")
      .map((w, i) => (i % 2 ? w.toUpperCase() : w.slice(0, Math.max(4, w.length - 1))))
      .join("  \n");
    expect(normalizeRecoveryKey(typed)).toBe(words);
  });

  it("catch a wrong word, a word not in the list and a missing word", () => {
    const words = encodeRecoveryKey(Buffer.alloc(32, 1)).split(" ");
    const swapped = [...words];
    swapped[3] = swapped[3] === "zoo" ? "zone" : "zoo";
    expect(() => normalizeRecoveryKey(swapped.join(" "))).toThrow(/doesn't add up/);
    const unknown = [...words];
    unknown[5] = "qqqq";
    expect(() => normalizeRecoveryKey(unknown.join(" "))).toThrow(/Word 6/);
    expect(() => normalizeRecoveryKey(words.slice(1).join(" "))).toThrow(/24 words/);
  });
});
