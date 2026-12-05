// @vitest-environment jsdom
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CalendarPicker,
  Chart,
  CompareMatrix,
  DataTable,
  DiffViewer,
  KanbanBoard,
  MapView,
  MetricCard,
  Pane,
  PollCard,
  Simulator,
  SurfacePane,
  WeatherCard,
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

describe("unified Prism Substrate SDK components", () => {
  it("switches SurfacePane between Tiled and Single layouts and renders MetricCard with sparkline", () => {
    const out = render(
      h(
        SurfacePane,
        { title: "Cluster Pulse", icon: "📊", defaultLayout: "tiled" },
        h(
          Pane,
          { title: "Throughput", icon: "zap", span: 6 },
          h(MetricCard, {
            label: "Completed jobs",
            value: 42,
            delta: "+14%",
            tone: "success",
            sparkline: [12, 24, 31, 42],
          }),
        ),
        h(
          Pane,
          { title: "Latency", icon: "⚡", span: 6 },
          h(MetricCard, { label: "Median", value: 184, unit: "ms", delta: "-8%", tone: "success" }),
        ),
      ),
    );
    const pane = out.querySelector(".tp-surface-pane");
    expect(pane?.getAttribute("data-layout")).toBe("tiled");
    expect(out.textContent).toContain("Cluster Pulse");
    expect(out.textContent).toContain("42");

    const singleBtn = [...out.querySelectorAll("button")].find((b) => b.textContent === "Single");
    act(() => {
      singleBtn?.click();
    });
    expect(pane?.getAttribute("data-layout")).toBe("single");
  });

  it("renders interactive SVG charts across variants with zero external assets", () => {
    const out = render(
      h(
        "div",
        null,
        h(Chart, {
          variant: "area",
          title: "Weekly jobs",
          categories: ["Mon", "Tue", "Wed"],
          series: [
            { id: "local", label: "Local", values: [10, 22, 30] },
            { id: "cloud", label: "Cloud", values: [4, 8, 12] },
          ],
        }),
        h(Chart, {
          variant: "donut",
          title: "Spend split",
          items: [
            { id: "vm", label: "Nodes", value: 75 },
            { id: "bkp", label: "Backups", value: 25 },
          ],
        }),
        h(Chart, {
          variant: "funnel",
          title: "Onboarding",
          items: [
            { id: "a", label: "Visited", value: 100 },
            { id: "b", label: "Started", value: 60 },
          ],
        }),
        h(Chart, {
          variant: "gauge",
          title: "Load",
          items: [{ id: "cpu", label: "CPU", value: 48, detail: "6 cores" }],
        }),
        h(Chart, { variant: "heatmap", rows: ["Mon"], columns: ["AM", "PM"], matrix: [[12, 34]] }),
        h(Chart, { variant: "range", ranges: [{ label: "API", min: 40, max: 180, avg: 95 }], unit: "ms" }),
        h(Chart, {
          variant: "radar",
          categories: ["Speed", "Cost", "Safety"],
          series: [{ id: "s", label: "Node", values: [8, 9, 10] }],
        }),
        h(Chart, { variant: "scatter", points: [{ x: 10, y: 20, label: "A", group: "Fast" }] }),
      ),
    );
    expect(out.querySelectorAll("figure.tp-chart").length).toBe(8);
    expect(out.querySelectorAll("img").length).toBe(0);
    expect(out.textContent).toContain("60% step");
    expect(out.textContent).toContain("48%");
  });

  it("supports DataTable, CompareMatrix, KanbanBoard, CalendarPicker, Simulator, WeatherCard, PollCard, DiffViewer and offline MapView", () => {
    const onSelectOption = vi.fn();
    const onConfirmSlot = vi.fn();
    const onSimSubmit = vi.fn();
    const onVote = vi.fn();
    const onPickPlace = vi.fn();

    const out = render(
      h(
        "div",
        null,
        h(DataTable, {
          caption: "Jobs",
          columns: [
            { key: "name", label: "Name" },
            { key: "runs", label: "Runs", align: "end", mono: true },
          ],
          rows: [
            { id: "1", name: "Audit", runs: 14 },
            { id: "2", name: "Backup", runs: 32 },
          ],
        }),
        h(CompareMatrix, {
          options: [
            {
              id: "local",
              name: "Local",
              price: "$0",
              recommended: true,
              specs: { AirGap: "Yes", Latency: "20ms" },
            },
            { id: "team", name: "Team", price: "$48", specs: { AirGap: "Yes", Latency: "42ms" } },
          ],
          onSelect: onSelectOption,
        }),
        h(KanbanBoard, { items: [{ id: "t1", title: "Ship SDK", status: "todo", priority: "High" }] }),
        h(CalendarPicker, {
          year: 2026,
          month: 12,
          selectedDay: 9,
          slots: ["10:00", "14:00"],
          onConfirm: onConfirmSlot,
        }),
        h(Simulator, {
          controls: [{ name: "nodes", label: "Nodes", kind: "slider", min: 1, max: 10, value: 3 }],
          outputs: [
            {
              label: "Total",
              base: 10,
              terms: [{ control: "nodes", multiplier: 5 }],
              prefix: "$",
              primary: true,
            },
          ],
          onSubmit: onSimSubmit,
        }),
        h(WeatherCard, {
          location: "Portland Harbor",
          days: [
            { day: "Fri", icon: "☀️", condition: "Clear", high: 64, low: 47 },
            { day: "Sat", icon: "🌧️", condition: "Rain", high: 55, low: 44 },
          ],
        }),
        h(PollCard, {
          question: "Release day",
          options: [
            { id: "fri", label: "Friday", icon: "🚀", votes: 3 },
            { id: "mon", label: "Monday", icon: "📅", votes: 5 },
          ],
          onVote,
        }),
        h(DiffViewer, {
          tabs: [
            { label: "Patch", lines: [{ type: "add", num: "1", text: "+unified" }] },
            { label: "JSON", code: '{"unified":true}' },
          ],
        }),
        h(MapView, {
          title: "Offsite stops",
          places: [
            { id: "p1", name: "Loomworks", icon: "🏢", category: "Workspace", lat: 45.5262, lng: -122.6814 },
            { id: "p2", name: "Harborline", icon: "☕", category: "Food", lat: 45.5245, lng: -122.6742 },
          ],
          route: ["p1", "p2"],
          onSelect: onPickPlace,
        }),
      ),
    );

    expect(out.querySelectorAll("img").length).toBe(0);

    const chooseBtn = [...out.querySelectorAll("button")].find((b) => b.textContent === "Choose Local");
    act(() => chooseBtn?.click());
    expect(onSelectOption).toHaveBeenCalledWith("local");

    const confirmBtn = [...out.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Confirm slot"),
    );
    act(() => confirmBtn?.click());
    expect(onConfirmSlot).toHaveBeenCalledWith({ date: "2026-12-09", slot: "10:00" });

    expect(out.textContent).toContain("$25");
    const applyBtn = [...out.querySelectorAll("button")].find((b) => b.textContent === "Apply configuration");
    act(() => applyBtn?.click());
    expect(onSimSubmit).toHaveBeenCalledWith({ nodes: 3 });

    const friBtn = [...out.querySelectorAll("button")].find((b) => b.textContent?.includes("Friday"));
    act(() => friBtn?.click());
    expect(onVote).toHaveBeenCalledWith("fri");

    const viewport = out.querySelector(".tp-map-viewport");
    const wheel = new WheelEvent("wheel", { deltaY: -140, bubbles: true, cancelable: true });
    act(() => {
      viewport?.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(out.textContent).toContain("z15");

    const selectPlaceBtn = [...out.querySelectorAll("button")].find((b) => b.textContent === "Select");
    act(() => selectPlaceBtn?.click());
    expect(onPickPlace).toHaveBeenCalledWith(expect.objectContaining({ id: "p1" }));
  });
});
