import { describe, expect, it } from "vitest";
import { parseEmails } from "./pages/InvitePage";
import { repoUrl, suggestedPrompt } from "./starting-point";

describe("the first space's starting point", () => {
  it("reads a repository as owner/name or an https address", () => {
    expect(repoUrl("acme/garden-shop")).toBe("https://github.com/acme/garden-shop");
    expect(repoUrl("https://git.example.org/acme/garden-shop")).toBe(
      "https://git.example.org/acme/garden-shop",
    );
    expect(repoUrl("garden-shop")).toBeNull();
    expect(repoUrl("http://example.org/a/b")).toBeNull();
  });

  it("becomes the first job's suggested prompt", () => {
    expect(suggestedPrompt({ kind: "repo", repo: "acme/garden-shop" })).toMatch(
      /^Clone https:\/\/github\.com\/acme\/garden-shop into \/work/,
    );
    expect(suggestedPrompt({ kind: "empty" })).toMatch(/what you can do here/);
  });
});

describe("invitations typed together", () => {
  it("splits on commas, spaces and lines, once each, and says which aren't addresses", () => {
    expect(parseEmails("Priya@example.org, lee@example.org\nlee@example.org; nobody")).toEqual({
      valid: ["priya@example.org", "lee@example.org"],
      invalid: ["nobody"],
    });
  });
});
