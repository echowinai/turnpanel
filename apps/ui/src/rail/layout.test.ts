import type { Space } from "@turnpanel/api";
import { describe, expect, it } from "vitest";
import { arrange, moveSpace, toLayout } from "./layout";

const space = (id: string, kind: "regular" | "super" = "regular") =>
  ({ id, name: id, kind }) as unknown as Space;
const spaces = [space("a"), space("b"), space("c"), space("d"), space("host", "super")];
const ids = (list: Space[]) => list.map((s) => s.id);

describe("rail layout", () => {
  it("keeps the server's order with no saved layout and leaves the Super Space out", () => {
    const a = arrange(spaces, { order: [], more: [] });
    expect(ids(a.rail)).toEqual(["a", "b", "c", "d"]);
    expect(a.more).toEqual([]);
  });

  it("follows the saved order and puts unknown (newly granted) spaces last", () => {
    const a = arrange(spaces, { order: ["c", "gone", "a"], more: [] });
    expect(ids(a.rail)).toEqual(["c", "a", "b", "d"]);
  });

  it("splits More from the rail", () => {
    const a = arrange(spaces, { order: ["a", "b", "c", "d"], more: ["b", "d"] });
    expect(ids(a.rail)).toEqual(["a", "c"]);
    expect(ids(a.more)).toEqual(["b", "d"]);
  });

  it("moves a space in front of another, across zones, or to the end", () => {
    const start = arrange(spaces, { order: [], more: ["d"] });
    expect(ids(moveSpace(start, "c", "rail", "a").rail)).toEqual(["c", "a", "b"]);
    const intoMore = moveSpace(start, "a", "more", null);
    expect(ids(intoMore.rail)).toEqual(["b", "c"]);
    expect(ids(intoMore.more)).toEqual(["d", "a"]);
    const back = moveSpace(intoMore, "d", "rail", "b");
    expect(ids(back.rail)).toEqual(["d", "b", "c"]);
  });

  it("returns the same object for a drop on itself or an unknown space", () => {
    const start = arrange(spaces, { order: [], more: [] });
    expect(moveSpace(start, "a", "rail", "a")).toBe(start);
    expect(moveSpace(start, "zzz", "rail", null)).toBe(start);
  });

  it("round-trips through toLayout", () => {
    const moved = moveSpace(arrange(spaces, { order: [], more: [] }), "d", "more", null);
    expect(toLayout(moved)).toEqual({ order: ["a", "b", "c", "d"], more: ["d"] });
  });
});
