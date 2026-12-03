import { describe, expect, it } from "vitest";
import { type AxNode, RefTable, renderSnapshot } from "./snapshot.js";

type TestNode = AxNode & { kids: TestNode[] };

let n = 0;
const node = (
  role: string,
  name: string,
  extra: Partial<AxNode> = {},
  children: TestNode[] = [],
): TestNode => {
  const id = String(++n);
  return {
    nodeId: id,
    role: { value: role },
    name: { value: name },
    backendDOMNodeId: 100 + n,
    childIds: children.map((c) => c.nodeId),
    ...extra,
    kids: children,
  };
};
const flatten = (root: TestNode): AxNode[] => {
  const out: AxNode[] = [root];
  for (const k of root.kids) {
    k.parentId = root.nodeId;
    out.push(...flatten(k));
  }
  return out;
};

describe("renderSnapshot", () => {
  it("numbers what can be acted on and leaves the rest plain", () => {
    const link = node("link", "About us", {
      properties: [{ name: "url", value: { value: "https://example.org/about" } }],
    });
    const button = node("button", "Add to cart");
    const heading = node("heading", "Garden Shop", { properties: [{ name: "level", value: { value: 1 } }] });
    const root = node("RootWebArea", "Shop", {}, [heading, link, button]);
    const refs = new RefTable();
    const snap = renderSnapshot(flatten(root), refs);
    expect(snap.text).toBe(
      [
        '- heading "Garden Shop" [level=1]',
        '- link "About us" [url=https://example.org/about] [ref=1]',
        '- button "Add to cart" [ref=2]',
      ].join("\n"),
    );
    expect(snap.elements).toBe(2);
    expect(snap.truncated).toBe(false);
  });

  it("keeps an element's number across snapshots, and gives new elements new numbers", () => {
    const refs = new RefTable();
    const a = node("button", "A");
    const b = node("button", "B");
    renderSnapshot(flatten(node("RootWebArea", "", {}, [a, b])), refs);
    const c = node("button", "C");
    const second = renderSnapshot(flatten(node("RootWebArea", "", {}, [c, b])), refs);
    expect(second.text).toBe(['- button "C" [ref=3]', '- button "B" [ref=2]'].join("\n"));
    expect(refs.backendNode(2)).toBe(b.backendDOMNodeId);
    refs.clear();
    expect(refs.backendNode(2)).toBeUndefined();
  });

  it("shows state, skips grouping nodes, repeated words and a label's text, and indents children", () => {
    const text = node("StaticText", "Plant");
    const label = node("LabelText", "Plant", {}, [text]);
    const select = node("combobox", "Plant", { value: { value: "Rose" } }, [
      node("option", "Rose", { properties: [{ name: "selected", value: { value: true } }] }),
    ]);
    const check = node("checkbox", "Agree", {
      properties: [
        { name: "checked", value: { value: true } },
        { name: "disabled", value: { value: true } },
      ],
    });
    const generic = node("generic", "", {}, [check]);
    const inner = node("StaticText", "About us");
    const link = node("link", "About us", {}, [inner]);
    const ignored = node("generic", "", { ignored: true }, [
      node("StaticText", "Visible through an ignored wrapper"),
    ]);
    const root = node("RootWebArea", "", {}, [label, select, generic, link, ignored]);
    const out = renderSnapshot(flatten(root), new RefTable()).text.split("\n");
    expect(out).toEqual([
      '- combobox "Plant" [value="Rose"] [ref=1]',
      '  - option "Rose" [selected] [ref=2]',
      '- checkbox "Agree" [checked] [disabled] [ref=3]',
      '- link "About us" [ref=4]',
      '- text "Visible through an ignored wrapper"',
    ]);
  });

  it("cuts the outline at the limit and says so", () => {
    const buttons = Array.from({ length: 50 }, (_, i) => node("button", `Button number ${i}`));
    const snap = renderSnapshot(flatten(node("RootWebArea", "", {}, buttons)), new RefTable(), 300);
    expect(snap.truncated).toBe(true);
    expect(snap.text).toMatch(/cut here/);
    expect(snap.text.length).toBeLessThan(450);
  });

  it("shortens very long names", () => {
    const long = node("button", "x".repeat(500));
    const snap = renderSnapshot(flatten(node("RootWebArea", "", {}, [long])), new RefTable());
    expect(snap.text.length).toBeLessThan(260);
    expect(snap.text).toContain("...");
  });
});
