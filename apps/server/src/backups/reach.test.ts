import type { Principal } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { session } from "../testing/fakes.js";
import { reach } from "./tools.js";

/** Just enough of a call for `reach`, which reads only the principal. */
const callAs = (principal: Principal) => ({ principal }) as never;

describe("restore points where the deployment closes the host", () => {
  const roles = (closed: boolean) => ({
    isOrgAdmin: () => true,
    spaceRole: () => "admin" as const,
    closed: (spaceId: string) => closed && spaceId === "spc_super",
  });

  it("are no one's for Computer or a local space, organization admins included", () => {
    expect(() => reach(callAs(session("usr_owner")), "spc_super", roles(true))).toThrow(
      expect.objectContaining({ code: "not_found" }),
    );
    expect(reach(callAs(session("usr_owner")), "spc_alpha", roles(true))).toBe("org");
    expect(reach(callAs(session("usr_owner")), "spc_super", roles(false))).toBe("org");
  });
});
