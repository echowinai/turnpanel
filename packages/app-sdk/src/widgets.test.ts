// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import {
  compactAge,
  WidgetAge,
  WidgetAvatar,
  WidgetBadge,
  WidgetBar,
  WidgetFrame,
  WidgetIcon,
  WidgetRing,
  WidgetRow,
  WidgetSparkline,
  WidgetStat,
  widgetTone,
} from "./react.js";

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

describe("compact widget building blocks", () => {
  it("draws a bar with its whole meaning as the meter's label and tooltip", () => {
    const out = render(
      h(WidgetBar, {
        value: 62.4,
        label: "Session usage 62%, resets 21:00",
        icon: h("svg"),
        caption: "Opus",
      }),
    );
    const meter = out.querySelector('[role="meter"]');
    expect(meter?.getAttribute("aria-label")).toBe("Session usage 62%, resets 21:00");
    expect(meter?.getAttribute("aria-valuenow")).toBe("62");
    expect(out.querySelector(".tp-wbar")?.getAttribute("title")).toBe("Session usage 62%, resets 21:00");
    expect(out.querySelector(".tp-wbar-fill")?.getAttribute("style")).toContain("width: 62%");
    expect(out.querySelector(".tp-wnum")?.textContent).toBe("62%");
    expect(out.querySelector(".tp-wbar-caption")?.textContent).toBe("Opus");
    // The icon and the number are decoration: the label already says them.
    expect(out.querySelector(".tp-wbar-head")?.getAttribute("aria-hidden")).toBe("true");
    expect(out.querySelector(".tp-wbar-head .tp-wnum")).not.toBeNull();
    // The bar sits on its own line under the text, never beside it.
    expect(out.querySelector(".tp-wbar-head .tp-wbar-track")).toBeNull();
    expect(out.querySelector(".tp-wbar > .tp-wbar-track")).not.toBeNull();
    expect(out.querySelector(".tp-wbar")?.getAttribute("data-tone")).toBe("primary");
  });

  it("says when a reading isn't known instead of drawing zero", () => {
    const out = render(h(WidgetBar, { value: null, label: "Weekly usage not reported" }));
    expect(out.querySelector('[role="meter"]')?.getAttribute("aria-valuetext")).toBe("Not reported");
    expect(out.querySelector(".tp-wnum")?.textContent).toBe("–");
    expect(out.querySelector(".tp-wbar")?.getAttribute("data-tone")).toBe("neutral");
  });

  it("colours a level only for its state", () => {
    expect(widgetTone(12)).toBe("primary");
    expect(widgetTone(70)).toBe("warning");
    expect(widgetTone(89.6)).toBe("error");
    expect(widgetTone(null)).toBe("neutral");
    expect(widgetTone(40, { base: "success", warn: 50 })).toBe("success");
  });

  it("draws a ring with the percent inside and a caption under it", () => {
    const out = render(
      h(WidgetRing, { value: 75, label: "RAM 75%, 12 GB / 16 GB", caption: "RAM", size: 40 }),
    );
    const ring = out.querySelector('[role="meter"]');
    expect(ring?.getAttribute("aria-label")).toBe("RAM 75%, 12 GB / 16 GB");
    expect(ring?.getAttribute("title")).toBe("RAM 75%, 12 GB / 16 GB");
    expect(ring?.getAttribute("data-tone")).toBe("warning");
    expect(out.querySelector(".tp-wring-num")?.textContent).toBe("75");
    expect(out.querySelector(".tp-wring-caption")?.textContent).toBe("RAM");
    expect(out.querySelector(".tp-wring-dial")?.getAttribute("style")).toContain("width: 40px");
    const arc = out.querySelector(".tp-wring-arc");
    const length = Number(arc?.getAttribute("stroke-dasharray"));
    expect(Number(arc?.getAttribute("stroke-dashoffset"))).toBeCloseTo(length / 4);
  });

  it("gives icons, stats, badges and avatars a text alternative", () => {
    const out = render(
      h(
        WidgetRow,
        { current: true },
        h(WidgetIcon, { label: "Claude Code" }, h("svg")),
        h(WidgetAvatar, { name: "Sam Rivera", label: "Sam Rivera (sam@example.org)", active: true }),
        h(WidgetStat, { value: "~8m", label: "Limit in about 8 minutes", tone: "warning" }),
        h(WidgetBadge, { tone: "warning", title: "Checking again after 21:00" }, "Paused"),
      ),
    );
    const row = out.querySelector(".tp-wrow");
    expect(row?.getAttribute("aria-current")).toBe("true");
    const imgs = [...out.querySelectorAll('[role="img"]')].map((n) => [
      n.getAttribute("aria-label"),
      n.getAttribute("title"),
    ]);
    expect(imgs).toEqual([
      ["Claude Code", "Claude Code"],
      ["Sam Rivera (sam@example.org)", "Sam Rivera (sam@example.org)"],
      ["Limit in about 8 minutes", "Limit in about 8 minutes"],
    ]);
    expect(out.querySelector(".tp-wavatar")?.textContent).toBe("SR");
    expect(out.querySelector(".tp-wavatar")?.getAttribute("data-active")).toBe("true");
    const badge = out.querySelector(".tp-wbadge");
    expect(badge?.textContent).toBe("Paused");
    expect(badge?.getAttribute("title")).toBe("Checking again after 21:00");
  });

  it("names an avatar from an email's local part", () => {
    const out = render(h(WidgetAvatar, { name: "morgan@example.org", label: "morgan@example.org" }));
    expect(out.querySelector(".tp-wavatar")?.textContent).toBe("M");
  });

  it("draws a trend line with its summary as the label", () => {
    const out = render(
      h(WidgetSparkline, { values: [10, 50, 30], label: "CPU over the last 6 s, 10% to 50%" }),
    );
    const svg = out.querySelector("svg.tp-wspark");
    expect(svg?.getAttribute("role")).toBe("img");
    expect(svg?.getAttribute("aria-label")).toBe("CPU over the last 6 s, 10% to 50%");
    expect(svg?.querySelector("polyline")?.getAttribute("points")?.split(" ")).toHaveLength(3);
  });

  it("shows how old a reading is in a few characters, the exact time on hover", () => {
    const at = Date.parse("2026-11-05T10:00:00Z");
    const out = render(h(WidgetAge, { at, now: at + 125_000 }));
    const time = out.querySelector("time");
    expect(time?.textContent).toBe("2m");
    expect(time?.getAttribute("aria-label")).toBe("Updated 2 min ago");
    expect(time?.getAttribute("datetime")).toBe("2026-11-05T10:00:00.000Z");
    expect(time?.getAttribute("title")).toMatch(/^Fetched /);
    act(() => root?.render(h(WidgetAge, { at, now: at + 20 * 60_000, outOfDate: true })));
    expect(time?.getAttribute("aria-label")).toBe("Updated 20 min ago, out of date");
    expect(time?.getAttribute("data-tone")).toBe("warning");
    expect([
      compactAge(0),
      compactAge(59 * 60_000),
      compactAge(3 * 3_600_000),
      compactAge(50 * 3_600_000),
    ]).toEqual(["now", "59m", "3h", "2d"]);
  });

  it("opens details in place from the title row, and keeps them out of the way otherwise", () => {
    const out = render(
      h(WidgetFrame, { title: "Usage", details: h("p", null, "Resets Nov 5, 21:00") }, h("p", null, "62%")),
    );
    const toggle = out.querySelector<HTMLButtonElement>(".tp-widget-toggle");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.getAttribute("aria-label")).toBe("Show Usage details");
    expect(out.textContent).not.toContain("Resets");
    act(() => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(toggle?.getAttribute("aria-label")).toBe("Hide Usage details");
    const details = out.querySelector(".tp-widget-details");
    expect(details?.textContent).toBe("Resets Nov 5, 21:00");
    expect(toggle?.getAttribute("aria-controls")).toBe(details?.id);
  });

  it("has no chevron without details", () => {
    const out = render(h(WidgetFrame, { title: "Loaded models" }, h("p", null, "qwen-8b")));
    expect(out.querySelector(".tp-widget-toggle")).toBeNull();
    expect(out.querySelector("section")?.getAttribute("aria-label")).toBe("Loaded models");
  });
});
