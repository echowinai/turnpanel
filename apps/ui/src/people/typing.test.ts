import { describe, expect, it } from "vitest";
import { typingSentence } from "./typing";

describe("typingSentence", () => {
  it("names up to three people, then counts the rest", () => {
    expect(typingSentence([])).toBe("");
    expect(typingSentence(["Priya"])).toBe("Priya is typing");
    expect(typingSentence(["Priya", "Sam"])).toBe("Priya and Sam are typing");
    expect(typingSentence(["Priya", "Sam", "Lee"])).toBe("Priya, Sam and Lee are typing");
    expect(typingSentence(["Priya", "Sam", "Lee", "Ana"])).toBe("Priya, Sam and 2 others are typing");
    expect(typingSentence(["A", "B", "C", "D", "E"])).toBe("A, B and 3 others are typing");
  });
});
