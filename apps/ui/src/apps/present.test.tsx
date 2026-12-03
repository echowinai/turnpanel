import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { usePresent } from "./present";

describe("usePresent", () => {
  it("pins the element over the window when full screen is not available, and Esc leaves", () => {
    const el = document.createElement("div");
    const { result } = renderHook(() => usePresent({ current: el }));
    expect(result.current.mode).toBe("off");
    act(() => result.current.enter());
    expect(result.current.mode).toBe("fallback");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(result.current.presenting).toBe(false);
  });
});
