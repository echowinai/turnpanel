import { describe, expect, it } from "vitest";
import { partialTagLength, splitReasoning, withoutReasoning } from "./reasoning.js";

describe("splitReasoning", () => {
  it("takes completed blocks out of the reply, with their raw offsets", () => {
    const content = "Intro. <think>reasoning here</think> Answer tail.";
    const { closed, live, visibleSegments } = splitReasoning(content);
    expect(closed).toEqual([{ text: "reasoning here", at: content.indexOf("<think>") }]);
    expect(live).toBeNull();
    expect(visibleSegments.map((s) => s.text.trim())).toEqual(["Intro.", "Answer tail."]);
  });

  it("leaves a reply with no tags alone", () => {
    const { closed, visible, visibleSegments } = splitReasoning("Plain answer, no tools.");
    expect(closed).toEqual([]);
    expect(visible).toBe("Plain answer, no tools.");
    expect(visibleSegments).toEqual([{ text: "Plain answer, no tools.", at: 0 }]);
  });

  it("reads an unclosed block as reasoning still streaming", () => {
    const { live, visible } = splitReasoning("Text. <think>still going");
    expect(live).toEqual({ text: "still going", at: 6 });
    expect(visible).toBe("Text. ");
  });

  it("keeps an open block live even before its first token", () => {
    expect(splitReasoning("<think>").live).toEqual({ text: "", at: 0 });
  });

  it("drops a hollow pre-filled block", () => {
    const { closed, visible } = splitReasoning("<think>\n\n</think>\n\nThe answer.");
    expect(closed).toEqual([]);
    expect(visible.trim()).toBe("The answer.");
  });

  it("parses several blocks in a row", () => {
    const { closed, visible } = splitReasoning("<think>one</think><think>two</think>Done.");
    expect(closed.map((b) => b.text)).toEqual(["one", "two"]);
    expect(visible).toBe("Done.");
  });

  it("reads the <think:opensource> variant", () => {
    const { closed, live, visible } = splitReasoning(
      "<think:opensource>plan it</think:opensource>Answer.<think:opensource>more",
    );
    expect(closed.map((b) => b.text)).toEqual(["plan it"]);
    expect(live?.text).toBe("more");
    expect(visible).toBe("Answer.");
  });

  it("treats a bare leading close as the end of a block the prompt opened", () => {
    const content = "The user wants a comparison. Let me verify the figures.</think>Here is the comparison.";
    const { closed, visible, visibleSegments } = splitReasoning(content);
    expect(closed).toEqual([{ text: "The user wants a comparison. Let me verify the figures.", at: 0 }]);
    expect(visible).toBe("Here is the comparison.");
    expect(visibleSegments[0]?.at).toBe(content.indexOf("</think>") + "</think>".length);
  });

  it("still parses balanced blocks after an implicit leading one", () => {
    const content = "First thoughts.</think>First answer.<think>More thoughts.</think>Second answer.";
    const { closed, visible } = splitReasoning(content);
    expect(closed.map((b) => b.text)).toEqual(["First thoughts.", "More thoughts."]);
    expect(visible).toBe("First answer.Second answer.");
  });

  it("recovers each continuation's implicit block from the step boundaries", () => {
    const content = "I should inspect the account.</think>I found it.Now list the events.</think>Two events.";
    const second = content.indexOf("Now list");
    const { closed, visibleSegments } = splitReasoning(content, [content.indexOf("inspect"), second]);
    expect(closed).toEqual([
      { text: "I should inspect the account.", at: 0 },
      { text: "Now list the events.", at: second },
    ]);
    expect(visibleSegments.map((s) => s.text)).toEqual(["I found it.", "Two events."]);
  });

  it("keeps a later unmatched close visible when no step boundary explains it", () => {
    const { closed, visible } = splitReasoning("<think>plan</think>Legitimate prose </think> tail.");
    expect(closed.map((b) => b.text)).toEqual(["plan"]);
    expect(visible).toBe("Legitimate prose </think> tail.");
  });

  it("drops a stray close with nothing before it", () => {
    const { closed, visible } = splitReasoning("</think>Direct answer.");
    expect(closed).toEqual([]);
    expect(visible).toBe("Direct answer.");
  });

  it("leaves hidden spans out, with any block inside them", () => {
    const content = "Keep. <hidden>discarded <think>junk</think></hidden> Tail.";
    const tailAt = content.indexOf("Tail.");
    const { closed, visible, visibleSegments } = splitReasoning(content, [tailAt]);
    expect(closed).toEqual([]);
    expect(visible).not.toContain("discarded");
    expect(visibleSegments.map((s) => s.at)).toEqual([0, tailAt]);
  });

  it("ignores a close inside a hidden span and nested hidden spans", () => {
    const { closed, visible } = splitReasoning(
      "<hidden>a<hidden>b</hidden>c</think></hidden>Real answer <think>why</think>done.",
    );
    expect(closed.map((b) => b.text)).toEqual(["why"]);
    expect(visible).toBe("Real answer done.");
  });

  it("splits visible text at breakpoints and drops whitespace-only gaps", () => {
    const content = "Before.\n\nAfter.";
    const gap = content.indexOf("\n\n");
    expect(splitReasoning(content, [gap, gap + 2]).visibleSegments.map((s) => s.text)).toEqual([
      "Before.",
      "After.",
    ]);
  });
});

describe("withoutReasoning", () => {
  it("returns only what a person reads", () => {
    expect(withoutReasoning("<think>private</think>\nHello.")).toBe("Hello.");
    expect(withoutReasoning("Plain.")).toBe("Plain.");
  });
});

describe("partialTagLength", () => {
  it("holds back the start of a tag that is still arriving", () => {
    expect(partialTagLength("Hello <thi")).toBe(4);
    expect(partialTagLength("Done.</thi")).toBe(5);
    expect(partialTagLength("x <")).toBe(1);
  });
  it("doesn't hold back ordinary text", () => {
    expect(partialTagLength("a < b")).toBe(0);
    expect(partialTagLength("<think>done")).toBe(0);
    expect(partialTagLength("no tags")).toBe(0);
  });
});
