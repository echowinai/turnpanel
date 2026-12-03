import { describe, expect, it } from "vitest";
import { authorText, newSkillText, skillProblems, stripFrontmatter } from "./skill-text";

describe("skill text", () => {
  it("accepts what a new skill starts with", () => {
    expect(skillProblems("release-notes", newSkillText("release-notes"))).toEqual([]);
  });

  it("names what is wrong", () => {
    expect(skillProblems("a", "No front matter")[0]).toMatch(/front matter/);
    expect(skillProblems("a", "---\nname: b\ndescription: d\n---\nx")[0]).toMatch(/must match/);
    expect(skillProblems("a", "---\nname: a\n---\nx")).toEqual([
      "Add a one-line description to the front matter.",
    ]);
    expect(skillProblems("a", "---\ndescription: d\n---\nx")).toEqual(["Add a name to the front matter."]);
    expect(skillProblems("a", '---\nname: "a"\ndescription: d\n---\nx')).toEqual([]);
  });

  it("strips front matter for the preview", () => {
    expect(stripFrontmatter("---\nname: a\n---\n\nBody")).toBe("\nBody");
    expect(stripFrontmatter("Body")).toBe("Body");
  });

  it("reads who made a revision", () => {
    expect(authorText('{"person":"usr_sam","via":"session"}')).toBe("a person");
    expect(authorText('{"job":"job_1"}')).toBe("a job");
    expect(authorText('{"via":"watcher"}')).toBe("a file edit");
    expect(authorText("not json")).toBe("not json");
  });
});
