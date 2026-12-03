// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Icon, iconNames, iconSizes } from "./react.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let el: HTMLElement;
function render(node: ReactElement) {
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  act(() => root?.render(node));
  return el;
}
afterEach(() => {
  act(() => root?.unmount());
  el.remove();
});

describe("the built-in icon set", () => {
  it("draws a named icon in currentColor on the 24-unit grid, hidden beside a word", () => {
    const svg = render(h(Icon, { name: "trash" })).querySelector("svg");
    expect(svg?.getAttribute("class")).toBe("tp-icon");
    expect(svg?.getAttribute("data-icon")).toBe("trash");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg?.getAttribute("width")).toBe("20");
    expect(svg?.getAttribute("height")).toBe("20");
    expect(svg?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.getAttribute("fill")).toBe("none");
    expect(svg?.getAttribute("stroke-width")).toBe("2");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.querySelectorAll("path").length).toBeGreaterThan(1);
  });

  it("names an icon that stands alone, and takes the size scale and a class", () => {
    const svg = render(
      h(Icon, { name: "flame", size: 24, label: "Streak", className: "lead" }),
    ).querySelector("svg");
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toBe("Streak");
    expect(svg?.hasAttribute("aria-hidden")).toBe(false);
    expect(svg?.getAttribute("width")).toBe("24");
    expect(svg?.getAttribute("class")).toBe("tp-icon lead");
    expect(iconSizes).toEqual([16, 20, 24]);
  });

  it("draws custom shapes on the same grid", () => {
    const svg = render(
      h(Icon, { paths: ["M4 12h16", { circle: [12, 12, 3] }, { rect: [3, 3, 18, 18, 4] }] }),
    ).querySelector("svg");
    expect(svg?.querySelector("path")?.getAttribute("d")).toBe("M4 12h16");
    expect(svg?.querySelector("circle")?.getAttribute("r")).toBe("3");
    expect(svg?.querySelector("rect")?.getAttribute("rx")).toBe("4");
  });

  it("keeps an unknown name's space and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const out = render(
      h("div", null, h(Icon, { name: "nope" as never }), h(Icon, { name: "nope" as never })),
    );
    expect(out.querySelectorAll("svg")).toHaveLength(2);
    expect(out.querySelector("svg")?.childElementCount).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("has every listed icon drawable, with shapes inside the grid", () => {
    expect(iconNames.length).toBeGreaterThanOrEqual(60);
    expect(new Set(iconNames).size).toBe(iconNames.length);
    for (const name of iconNames) {
      const svg = render(h(Icon, { name })).querySelector("svg");
      expect(svg?.childElementCount, name).toBeGreaterThan(0);
      for (const c of svg?.querySelectorAll("circle") ?? []) {
        const [cx = 0, cy = 0, r = 0] = ["cx", "cy", "r"].map((a) => Number(c.getAttribute(a)));
        expect(cx - r >= 0 && cy - r >= 0 && cx + r <= 24 && cy + r <= 24, name).toBe(true);
      }
      act(() => root?.unmount());
      el.remove();
    }
    root = undefined;
    el = document.createElement("div");
  });
});
