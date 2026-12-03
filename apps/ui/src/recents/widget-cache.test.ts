import { afterEach, describe, expect, it } from "vitest";
import {
  clearWidgetCacheMemory,
  readWidgetCache,
  WIDGET_CACHE_MAX_AGE_MS,
  writeWidgetCache,
} from "./widget-cache";

afterEach(() => {
  clearWidgetCacheMemory();
  window.localStorage.clear();
});

describe("the widgets' last readings", () => {
  it("come back after a reload, for the same person only", () => {
    writeWidgetCache("usr_priya", "vitals", { cpuPercent: 42 }, 1000);
    clearWidgetCacheMemory();
    expect(readWidgetCache("usr_priya", "vitals", 2000)).toEqual({ cpuPercent: 42 });
    expect(readWidgetCache("usr_sam", "vitals", 2000)).toBeUndefined();
  });

  it("are kept per name, so one space's VM never shows under another", () => {
    writeWidgetCache("usr_priya", "vm.spc_a", { cpuPercent: 10 }, 1000);
    expect(readWidgetCache("usr_priya", "vm.spc_b", 1000)).toBeUndefined();
  });

  it("are not shown once they are a day old", () => {
    writeWidgetCache("usr_priya", "models", { items: [] }, 1000);
    expect(readWidgetCache("usr_priya", "models", 1000 + WIDGET_CACHE_MAX_AGE_MS + 1)).toBeUndefined();
  });

  it("are shown at any age to a widget that asks for that (the VM's)", () => {
    writeWidgetCache("usr_priya", "vm.spc_a", { cpuPercent: 10 }, 1000);
    expect(
      readWidgetCache("usr_priya", "vm.spc_a", 1000 + 30 * WIDGET_CACHE_MAX_AGE_MS, Number.POSITIVE_INFINITY),
    ).toEqual({ cpuPercent: 10 });
  });

  it("read a damaged store as nothing kept", () => {
    window.localStorage.setItem("turnpanel.ui.usr_priya.widgets.vitals", "{not json");
    expect(readWidgetCache("usr_priya", "vitals", 1000)).toBeUndefined();
  });
});
