import { describe, expect, it } from "vitest";
import { deviceHints, isLowSpecDevice } from "./device";

describe("deviceHints and isLowSpecDevice", () => {
  it("defaults to non-low-spec when browser hints are absent", () => {
    expect(deviceHints({})).toEqual({
      deviceMemory: null,
      hardwareConcurrency: null,
      saveData: false,
      lowSpec: false,
    });
    expect(isLowSpecDevice({})).toBe(false);
  });

  it("identifies low-RAM, low-core, and Save-Data devices", () => {
    expect(isLowSpecDevice({ deviceMemory: 2, hardwareConcurrency: 8 })).toBe(true);
    expect(isLowSpecDevice({ deviceMemory: 4, hardwareConcurrency: 8 })).toBe(true);
    expect(isLowSpecDevice({ deviceMemory: 8, hardwareConcurrency: 4 })).toBe(true);
    expect(isLowSpecDevice({ deviceMemory: 8, hardwareConcurrency: 2 })).toBe(true);
    expect(isLowSpecDevice({ deviceMemory: 8, hardwareConcurrency: 8, connection: { saveData: true } })).toBe(
      true,
    );
    expect(
      isLowSpecDevice({ deviceMemory: 8, hardwareConcurrency: 8, connection: { effectiveType: "2g" } }),
    ).toBe(true);
  });

  it("keeps full budgets on capable desktop/mobile devices", () => {
    expect(
      isLowSpecDevice({
        deviceMemory: 8,
        hardwareConcurrency: 8,
        connection: { saveData: false, effectiveType: "4g" },
      }),
    ).toBe(false);
  });
});
