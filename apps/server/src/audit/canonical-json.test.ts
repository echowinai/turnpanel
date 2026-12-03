import { describe, expect, it } from "vitest";
import { canonicalize } from "./canonical-json.js";

describe("canonical JSON (RFC 8785)", () => {
  it("reproduces the RFC's worked example", () => {
    // Numbers go through JSON.parse so the RFC's literal spellings (1E30, 4.50) are exercised.
    const numbers: unknown = JSON.parse(
      "[333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001]",
    );
    const input = {
      numbers,
      string: '\u20ac$\u000f\nA\'B"\\\\"/',
      literals: [null, true, false],
    };
    const expected = String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`;
    expect(canonicalize(input)).toBe(expected);
  });

  it("sorts keys by UTF-16 code units, not code points", () => {
    const input = {
      "€": "Euro Sign",
      "\r": "Carriage Return",
      דּ: "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\u{1F600}": "Emoji: Grinning Face",
      "\u0080": "Control",
      ö: "Latin Small Letter O With Diaeresis",
    };
    expect(Object.keys(JSON.parse(canonicalize(input)))).toEqual([
      "1",
      "\r",
      "\u0080",
      "ö",
      "€",
      "\u{1F600}",
      "דּ",
    ]);
  });

  it("uses ECMAScript number text", () => {
    expect(canonicalize([0, -0, 1e21, 1e-7, 123456789012345680000, 0.1 + 0.2])).toBe(
      "[0,0,1e+21,1e-7,123456789012345680000,0.30000000000000004]",
    );
    expect(() => canonicalize(Number.NaN)).toThrow();
    expect(() => canonicalize(Number.POSITIVE_INFINITY)).toThrow();
  });

  it("drops undefined object members and nests recursively", () => {
    expect(canonicalize({ b: [1, { z: 1, a: undefined, y: null }], a: "x" })).toBe(
      '{"a":"x","b":[1,{"y":null,"z":1}]}',
    );
  });
});
