import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import { loadHostEnvironment } from "./host.js";

describe("loadHostEnvironment", () => {
  it("keeps only what finds programs and a home, never the server's settings", () => {
    const env = loadHostEnvironment(
      { PATH: "/usr/bin", HOME: "/Users/sam", TURNPANEL_SECRET: "x", AWS_SECRET_ACCESS_KEY: "y" },
      "/app/node/bin",
    );
    expect(Object.keys(env).sort()).toEqual(["HOME", "PATH"]);
  });

  it("adds the server's Node folder after the person's own PATH, once", () => {
    const own = ["/usr/bin", "/bin"].join(delimiter);
    expect(loadHostEnvironment({ PATH: own }, "/app/node/bin").PATH).toBe(
      ["/usr/bin", "/bin", "/app/node/bin"].join(delimiter),
    );
    const already = ["/app/node/bin", "/usr/bin"].join(delimiter);
    expect(loadHostEnvironment({ PATH: already }, "/app/node/bin").PATH).toBe(already);
    expect(loadHostEnvironment({}, "/app/node/bin").PATH).toBe("/app/node/bin");
  });
});
