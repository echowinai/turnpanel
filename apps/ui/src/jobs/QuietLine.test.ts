import { describe, expect, it } from "vitest";
import { cleanApprovalTitle } from "./QuietLine";

describe("an approval's title", () => {
  it("reads an integration tool as a connection and an action", () => {
    expect(
      cleanApprovalTitle("Allow Int Productivity Jobs Start: TurnPanel _int_productivity_jobs_start"),
    ).toBe("Allow productivity: jobs start");
    expect(cleanApprovalTitle("Allow TurnPanel int.acme.jobs.start")).toBe("Allow acme: jobs start");
  });
  it("reads another TurnPanel tool as words", () => {
    expect(cleanApprovalTitle("Allow Files Read: TurnPanel files_read")).toBe("Allow TurnPanel files: read");
  });
  it("leaves any other title alone", () => {
    expect(cleanApprovalTitle("Allow Bash: ls notes")).toBe("Allow Bash: ls notes");
    expect(cleanApprovalTitle("Run a command")).toBe("Run a command");
  });
});

it.each([
  ["Use turnpanel: apps_list", "Allow listing apps using TurnPanel"],
  ["Allow mcp__turnpanel__files_read?", "Allow reading a file using TurnPanel"],
  ["Deny mcp__turnpanel__files_read", "Deny reading a file using TurnPanel"],
  ["Allow mcp.turnpanel.jobs_start", "Allow starting helper using TurnPanel"],
  ["Allow mcp.github.create_issue", "Allow create issue using Github"],
  ["Allow int_stripe_stripe_api_read", "Allow stripe api read using Stripe"],
])("uses permission wording for %s", (title, expected) => {
  expect(cleanApprovalTitle(title)).toBe(expected);
  expect(cleanApprovalTitle(title)).not.toContain("…");
});
