import { describe, expect, it } from "vitest";
import { createRedactor, createStreamRedactor } from "./redact.js";

const token = "sk-test-7f3a9c2e1b";
const secrets = [{ name: "API_TOKEN", value: token }];

describe("redact", () => {
  it("redacts nested values without mutating the input and names the secret", () => {
    const input = { a: `key ${token}`, list: [token, 5, null, { deep: `x${token}y` }], n: true };
    const copy = structuredClone(input);
    const out = createRedactor(secrets).redact(input);
    expect(input).toEqual(copy);
    expect(out.value).toEqual({
      a: "key ‹secret:API_TOKEN›",
      list: ["‹secret:API_TOKEN›", 5, null, { deep: "x‹secret:API_TOKEN›y" }],
      n: true,
    });
    expect(out.redacted).toEqual(["API_TOKEN"]);
  });

  it("returns an empty list when nothing matched", () => {
    expect(createRedactor(secrets).redact({ a: "clean" }).redacted).toEqual([]);
  });

  it("catches base64, base64url, URL and hex encodings", () => {
    const value = "p@ss/w?rd+ü~~~>>>";
    const r = createRedactor([{ name: "PW", value }]);
    const buf = Buffer.from(value);
    for (const form of [
      value,
      buf.toString("base64"),
      buf.toString("base64url"),
      encodeURIComponent(value),
      buf.toString("hex"),
    ]) {
      expect(r.redactText(`a ${form} b`).text).toBe("a ‹secret:PW› b");
    }
  });

  it("ignores values shorter than six characters", () => {
    const r = createRedactor([{ name: "SHORT", value: "abc12" }]);
    expect(r.redactText("abc12 abc12").text).toBe("abc12 abc12");
  });

  it("redacts overlapping secrets, longest first", () => {
    const r = createRedactor([
      { name: "SHORT", value: "abcdef" },
      { name: "LONG", value: "abcdefghij" },
    ]);
    const out = r.redactText("x abcdefghij y abcdef");
    expect(out.text).toBe("x ‹secret:LONG› y ‹secret:SHORT›");
    expect(out.redacted.sort()).toEqual(["LONG", "SHORT"]);
  });

  it("does nothing with no secrets", () => {
    expect(createRedactor([]).redact({ a: "b" }).value).toEqual({ a: "b" });
  });

  it("escapes regex characters in values", () => {
    const r = createRedactor([{ name: "RX", value: "a.b*c(d)[e]" }]);
    expect(r.redactText("a.b*c(d)[e] aXb*c(d)[e]").text).toBe("‹secret:RX› aXb*c(d)[e]");
  });
});

describe("stream redactor", () => {
  it("redacts a secret split across chunks and holds nothing back at the end", () => {
    const s = createStreamRedactor(secrets);
    const names: string[] = [];
    let out = "";
    for (const chunk of ["the key is sk-te", "st-7f3a", "9c2e1b and more", " text"]) {
      const r = s.push(chunk);
      out += r.text;
      names.push(...r.redacted);
    }
    const end = s.end();
    out += end.text;
    names.push(...end.redacted);
    expect(out).toBe("the key is ‹secret:API_TOKEN› and more text");
    expect(names).toEqual(["API_TOKEN"]);
    expect(out).not.toContain("sk-te");
  });

  it("never releases a partial secret early", () => {
    const s = createStreamRedactor(secrets);
    expect(s.push("hello sk-test-7f").text).not.toContain("sk-");
    expect(s.push("3a9c2e1b").text).toBe("");
    expect(s.end().text).toBe("hello ‹secret:API_TOKEN›");
  });

  it("matches the one-shot result for any split", () => {
    const text = `a ${token} b ${Buffer.from(token).toString("hex")} c`;
    const expected = createRedactor(secrets).redactText(text).text;
    for (let i = 0; i <= text.length; i += 3) {
      const s = createStreamRedactor(secrets);
      expect(s.push(text.slice(0, i)).text + s.push(text.slice(i)).text + s.end().text).toBe(expected);
    }
  });
});
