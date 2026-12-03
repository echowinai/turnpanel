import { afterEach, describe, expect, it } from "vitest";
import { edition, has, registerFeatures, resetEdition, why } from "./index.js";

afterEach(resetEdition);

describe("the edition module", () => {
  it("has no features in Server Edition", () => {
    expect(edition()).toBe("community");
    expect(has("sso")).toBe(false);
    expect(why("sso")).toBe("not_in_edition");
  });

  it("reports features registered by a module, subject to its licence", () => {
    registerFeatures(["sso", "audit_streams"], { covers: (f) => (f === "sso" ? null : "licence_expired") });
    expect(edition()).toBe("enterprise");
    expect(has("sso")).toBe(true);
    expect(why("audit_streams")).toBe("licence_expired");
    expect(why("scim")).toBe("not_in_edition");
  });
});
