import { describe, expect, it } from "vitest";
import { titleOrganization, windowTitle } from "./window-title";

describe("the window title", () => {
  it("names the organization, then the space, then TurnPanel", () => {
    expect(windowTitle({ organization: "Acme Studio", space: "Garden Shop" })).toBe(
      "Acme Studio - Garden Shop - TurnPanel",
    );
  });

  it("follows the open job after TurnPanel", () => {
    expect(
      windowTitle({ organization: "Acme Studio", space: "Garden Shop", job: "🛠️ Fix Postgres Migration" }),
    ).toBe("Acme Studio - Garden Shop - TurnPanel - 🛠️ Fix Postgres Migration");
  });

  it("on an unnamed Personal instance, starts with the space", () => {
    expect(
      windowTitle({ organization: titleOrganization({ organization: null }), space: "Garden Shop" }),
    ).toBe("Garden Shop - TurnPanel");
  });

  it("leaves out a part with no value, with no stray dashes", () => {
    expect(windowTitle({})).toBe("TurnPanel");
    expect(windowTitle({ organization: "Acme Studio" })).toBe("Acme Studio - TurnPanel");
    expect(windowTitle({ space: "Garden Shop", job: "  " })).toBe("Garden Shop - TurnPanel");
    expect(windowTitle({ organization: " ", space: null, job: "Weekly report" })).toBe(
      "TurnPanel - Weekly report",
    );
  });
});

describe("the organization the title names", () => {
  it("is the organization's name, or on Personal the instance's", () => {
    expect(titleOrganization({ organization: "Acme Studio" })).toBe("Acme Studio");
    expect(titleOrganization({ organization: "  Acme Studio " })).toBe("Acme Studio");
  });

  it("is none while the organization has no name", () => {
    expect(titleOrganization({ organization: null })).toBeUndefined();
    expect(titleOrganization({ organization: "  " })).toBeUndefined();
    expect(titleOrganization({})).toBeUndefined();
  });

  it("is none before the server has answered", () => {
    expect(titleOrganization(undefined)).toBeUndefined();
  });
});
