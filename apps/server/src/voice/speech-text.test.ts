import { describe, expect, it } from "vitest";
import { finaliseDictation, SentenceStream, SpokenWords, toSpeakable } from "./speech-text.js";

describe("toSpeakable", () => {
  it("summarises code, tables and links instead of reading them", () => {
    const md =
      "Here:\n```ts\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee [the docs](https://example.org/docs) or https://example.org/x.";
    const spoken = toSpeakable(md);
    expect(spoken).toContain("I've put the code on screen.");
    expect(spoken).toContain("There's a table on screen with the details.");
    expect(spoken).toContain("the docs");
    expect(spoken).not.toContain("example.org");
    expect(spoken).not.toContain("const a");
  });

  it("keeps Director links and file paths out of spoken answers", () => {
    expect(
      toSpeakable(
        'Ready. <action id="jobs.open" jobId="job_a" /> <button path="/work/report.pdf">Open report</button>',
      ),
    ).toBe("Ready. Open report");
  });

  it("drops markdown marks and citation chips but keeps the words", () => {
    expect(toSpeakable("## Title\n- **bold** and _soft_ `code` [1] [source: x]")).toBe(
      "Title bold and soft code",
    );
  });
});

describe("SentenceStream", () => {
  it("returns sentences as they complete and the rest on flush", () => {
    const s = new SentenceStream();
    let text = "The first sentence is here. The second";
    const out = [...s.feed(text)];
    expect(out).toEqual(["The first sentence is here."]);
    text += " one is longer. And a tail";
    out.push(...s.feed(text));
    out.push(...s.flush(text));
    expect(out.join(" ")).toBe("The first sentence is here. The second one is longer. And a tail");
  });

  it("holds back an open code fence until it closes", () => {
    const s = new SentenceStream();
    expect(s.feed("Look. ```js\nlet x = 1.\n")).toEqual([]);
    expect(s.feed("Look. ```js\nlet x = 1.\n``` Done. ").join(" ")).toContain("on screen");
  });

  it("does not cut inside numbers or abbreviations before numbers", () => {
    const s = new SentenceStream();
    const out = s.feed("It cost $2.56 billion in total. Rs. 670 was the price. ");
    expect(out.join(" ")).toBe("It cost $2.56 billion in total. Rs. 670 was the price.");
  });
});

describe("finaliseDictation", () => {
  it("collapses whitespace and optionally adds the separating space", () => {
    expect(finaliseDictation("  hello   world \n")).toBe("hello world");
    expect(finaliseDictation("hello", { trailingSpace: true })).toBe("hello ");
    expect(finaliseDictation("   ", { trailingSpace: true })).toBe("");
  });
});

describe("SpokenWords", () => {
  it("releases whole words before punctuation and drains only the new suffix", () => {
    const s = new SpokenWords();
    expect(s.feed("The bu", false)).toBe("The");
    expect(s.feed("The build is ", false)).toBe("build is");
    expect(s.feed("The build is ", false)).toBe("");
    expect(s.feed("The build is done.", true)).toBe("done.");
  });
  it("holds unfinished markup and never reads the destination or quiet marker", () => {
    const s = new SpokenWords();
    expect(s.feed('Please check <button path="/work/secret file', false)).toBe("Please check");
    expect(s.feed('Please check <button path="/work/secret file">this report</button> [quiet]', true)).toBe(
      "this report",
    );
    expect(new SpokenWords().feed("[quiet]", true)).toBe("");
  });
});
