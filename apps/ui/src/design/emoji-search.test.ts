import { expect, it } from "vitest";
import { searchEmoji } from "./emoji-search";

it("ranks exact names ahead of related emoji and partial matches", () => {
  expect(searchEmoji("cat")[0]?.[0]).toBe("🐈");
  expect(searchEmoji("screen").map(([char]) => char)).toEqual(["🖥️", "📱", "💻", "📺"]);
});

it("combines name and keyword fragments in any order", () => {
  expect(searchEmoji("MONI desk")[0]?.[0]).toBe("🖥️");
  expect(searchEmoji("developer woman")[0]?.[0]).toBe("👩‍💻");
  expect(searchEmoji("tv")[0]?.[0]).toBe("📺");
});
