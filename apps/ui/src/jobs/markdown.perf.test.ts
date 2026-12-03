import { describe, expect, it } from "vitest";
import { highlightCode } from "./highlight";
import { splitStreamingBlocks } from "./markdown";

describe("splitStreamingBlocks", () => {
  it("returns short messages as one block without splitting", () => {
    const text = "Hello world.\n\nSecond paragraph.";
    expect(splitStreamingBlocks(text)).toEqual([text]);
  });

  it("splits long streaming prose into independent blocks at safe blank-line boundaries", () => {
    const para = "A".repeat(250);
    const text = `${para}\n\n${para}\n\n${para}`;
    const blocks = splitStreamingBlocks(text);
    expect(blocks).toEqual([para, para, para]);
  });

  it("never splits inside fenced code blocks or display math blocks", () => {
    const intro = "I".repeat(300);
    const code = "```ts\nconst a = 1;\n\nconst b = 2;\n```";
    const math = "$$\n\\int_0^1 x\\,dx\n\n= \\frac{1}{2}\n$$";
    const tail = "T".repeat(300);
    const text = `${intro}\n\n${code}\n\n${math}\n\n${tail}`;
    const blocks = splitStreamingBlocks(text);
    expect(blocks).toEqual([intro, code, math, tail]);
  });

  it("keeps loose lists and blockquotes together with their continuations", () => {
    const intro = "P".repeat(350);
    const list = "- first item\n\n- second item\n\n  continuation line";
    const tail = "Q".repeat(300);
    const text = `${intro}\n\n${list}\n\n${tail}`;
    expect(splitStreamingBlocks(text)).toEqual([intro, list, tail]);
  });

  it("falls back to a single block when reference link definitions are present", () => {
    const body = `${"R".repeat(400)}\n\nSee [docs][1].\n\n[1]: https://example.org\n\n${"S".repeat(300)}`;
    expect(splitStreamingBlocks(body)).toEqual([body]);
  });
});

describe("highlightCode cache", () => {
  it("returns identical highlighted HTML across repeated calls for the same block", () => {
    const first = highlightCode("const x: number = 42;", "ts");
    const second = highlightCode("const x: number = 42;", "ts");
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });
});
