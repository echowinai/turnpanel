import { describe, expect, it } from "vitest";
import { connectionRoute } from "./integrations.js";

describe("connectionRoute", () => {
  it("opens the connection's own page in the space's integration settings", () => {
    expect(connectionRoute("spc_alpha", "int_linear")).toBe(
      "/spaces/spc_alpha/settings/integrations?connection=int_linear",
    );
  });
});
