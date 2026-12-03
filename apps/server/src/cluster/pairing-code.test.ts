import { describe, expect, it } from "vitest";
import { decodeInvite, encodeInvite } from "./pairing.js";
import { pairingCode } from "./pairing-code.js";

describe("pairing code", () => {
  it("is six words and the same on both machines whichever way round the keys are given", () => {
    const code = pairingCode("keyA", "keyB", "nonce-a", "nonce-b");
    expect(code.split(" ")).toHaveLength(6);
    expect(pairingCode("keyB", "keyA", "nonce-a", "nonce-b")).toBe(code);
  });

  it("changes with any key or nonce, so a machine in the middle shows different words", () => {
    const code = pairingCode("keyA", "keyB", "nonce-a", "nonce-b");
    expect(pairingCode("keyA", "keyX", "nonce-a", "nonce-b")).not.toBe(code);
    expect(pairingCode("keyA", "keyB", "nonce-a", "nonce-x")).not.toBe(code);
  });
});

describe("invites", () => {
  it("round-trips and rejects anything else with a message that says what to do", () => {
    const text = encodeInvite({ v: 1, node: "node_a", key: "k", addresses: ["192.0.2.10:7338"], token: "t" });
    expect(decodeInvite(`  ${text}\n`).addresses).toEqual(["192.0.2.10:7338"]);
    expect(() => decodeInvite("hello")).toThrow(/isn't a TurnPanel join invite/);
    expect(() => decodeInvite("tpj1.bm90IGpzb24")).toThrow(/isn't a TurnPanel join invite/);
  });
});
