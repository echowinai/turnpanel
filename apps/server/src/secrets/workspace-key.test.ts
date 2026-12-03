import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateDataKey, unwrap, wrapForNode } from "./workspace-key.js";

describe("organization data key", () => {
  it("wraps and unwraps for a node", () => {
    const nodeKey = randomBytes(32);
    const dataKey = generateDataKey();
    expect(dataKey).toHaveLength(32);
    const wrapped = wrapForNode(dataKey, nodeKey, "node_a");
    expect(unwrap(wrapped, nodeKey, "node_a").equals(dataKey)).toBe(true);
  });

  it("fails for another node id or another node key", () => {
    const nodeKey = randomBytes(32);
    const wrapped = wrapForNode(generateDataKey(), nodeKey, "node_a");
    expect(() => unwrap(wrapped, nodeKey, "node_b")).toThrow();
    expect(() => unwrap(wrapped, randomBytes(32), "node_a")).toThrow();
  });
});
