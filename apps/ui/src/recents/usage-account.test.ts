import { describe, expect, it } from "vitest";
import { usageAccountLabel } from "./usage-account";

describe("usageAccountLabel", () => {
  it("shows the email alone with one account, even when it has a name", () => {
    expect(usageAccountLabel({ account: "sam@example.org", accounts: 1, accountName: "Work" })).toEqual({
      text: "sam@example.org",
      title: "sam@example.org",
      active: false,
    });
    // A harness that doesn't count its accounts has one at most.
    expect(usageAccountLabel({ account: "sam@example.org" })?.active).toBe(false);
  });

  it("says nothing when one account has no email", () => {
    expect(usageAccountLabel({ account: null, accounts: 1, accountName: "Work" })).toBeNull();
    expect(usageAccountLabel({ account: null })).toBeNull();
  });

  it("names the account in use by the person's name when there are several, with the email on hover", () => {
    expect(usageAccountLabel({ account: "sam@example.org", accounts: 2, accountName: "Work" })).toEqual({
      text: "Work",
      title: "Work (sam@example.org), the account in use of 2",
      active: true,
    });
  });

  it("falls back to the email when the account in use has no name", () => {
    expect(usageAccountLabel({ account: "sam@example.org", accounts: 3, accountName: null })).toEqual({
      text: "sam@example.org",
      title: "sam@example.org, the account in use of 3",
      active: true,
    });
    expect(usageAccountLabel({ account: "sam@example.org", accounts: 2, accountName: "  " })?.text).toBe(
      "sam@example.org",
    );
  });

  it("names it without an email when the harness doesn't say whose it is", () => {
    expect(usageAccountLabel({ account: null, accounts: 2, accountName: "Personal" })).toEqual({
      text: "Personal",
      title: "Personal, the account in use of 2",
      active: true,
    });
    expect(usageAccountLabel({ account: null, accounts: 2, accountName: null })).toBeNull();
  });

  it("doesn't repeat a name that is the email", () => {
    expect(
      usageAccountLabel({ account: "sam@example.org", accounts: 2, accountName: "sam@example.org" })?.title,
    ).toBe("sam@example.org, the account in use of 2");
  });
});
