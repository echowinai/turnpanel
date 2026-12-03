import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { open, seal } from "./cipher.js";

const key = randomBytes(32);

describe("cipher", () => {
  it("round trips and uses a fresh nonce each time", () => {
    const a = seal("sk-test-7f3a9c2e1b", key, "secret:sec_1");
    const b = seal("sk-test-7f3a9c2e1b", key, "secret:sec_1");
    expect(a.nonce).toHaveLength(12);
    expect(a.nonce.equals(b.nonce)).toBe(false);
    expect(open(a.ciphertext, a.nonce, key, "secret:sec_1")).toBe("sk-test-7f3a9c2e1b");
  });

  it("handles empty and non-ASCII text", () => {
    for (const text of ["", "pässwörd-日本"]) {
      const s = seal(text, key, "x");
      expect(open(s.ciphertext, s.nonce, key, "x")).toBe(text);
    }
  });

  it("fails on tampered ciphertext, wrong row, or wrong key without revealing values", () => {
    const s = seal("sk-test-7f3a9c2e1b", key, "secret:sec_1");
    const tampered = Buffer.from(s.ciphertext);
    tampered[0] = (tampered[0] ?? 0) ^ 1;
    expect(() => open(tampered, s.nonce, key, "secret:sec_1")).toThrow(/Could not decrypt/);
    expect(() => open(s.ciphertext, s.nonce, key, "secret:sec_2")).toThrow(/Could not decrypt/);
    expect(() => open(s.ciphertext, s.nonce, randomBytes(32), "secret:sec_1")).toThrow(/Could not decrypt/);
    try {
      open(s.ciphertext, s.nonce, key, "secret:sec_2");
    } catch (error) {
      expect(String(error)).not.toContain("sk-test");
    }
  });

  it("rejects a key of the wrong size and malformed input", () => {
    expect(() => seal("x", randomBytes(16), "a")).toThrow(/32 bytes/);
    expect(() => open(Buffer.alloc(3), Buffer.alloc(12), key, "a")).toThrow(/malformed/);
  });
});
