import { describe, expect, it } from "vitest";
import { personDisplayName } from "./display-name.js";

describe("person names in app context, presence and activity", () => {
  it.each([undefined, null, "", "  ", "you@personal.invalid", "Another@Personal.Invalid"])(
    "replaces the local placeholder or missing name %j with You",
    (name) => expect(personDisplayName(name, true)).toBe("You"),
  );
  it("keeps real names and server display names", () => {
    expect(personDisplayName("Sam Rivera", true)).toBe("Sam Rivera");
    expect(personDisplayName("sam@example.org", false)).toBe("sam@example.org");
    expect(personDisplayName(undefined, false)).toBe("Someone");
  });
});
