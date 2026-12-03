import { describe, expect, it } from "vitest";
import { loadCliEnvironment } from "./cli.js";

describe("loadCliEnvironment", () => {
  it("reads the url, token, colour switch and home", () => {
    const env = loadCliEnvironment({
      TURNPANEL_URL: " http://node.example.test:7337 ",
      TURNPANEL_TOKEN: "tp_key_abc",
      NO_COLOR: "1",
      HOME: "/home/alex",
    });
    expect(env).toEqual({
      url: "http://node.example.test:7337",
      token: "tp_key_abc",
      noColor: true,
      home: "/home/alex",
    });
  });

  it("treats empty values as unset", () => {
    const env = loadCliEnvironment({ TURNPANEL_URL: "", TURNPANEL_TOKEN: " ", NO_COLOR: "", HOME: "/h" });
    expect(env.url).toBeUndefined();
    expect(env.token).toBeUndefined();
    expect(env.noColor).toBe(false);
  });
});
