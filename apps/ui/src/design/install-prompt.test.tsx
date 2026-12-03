import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useInstallPrompt } from "./install-prompt";

describe("useInstallPrompt", () => {
  it("offers nothing until the browser offers an install, then installs once", async () => {
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.state.kind).toBe("none");
    const prompt = vi.fn().mockResolvedValue(undefined);
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt,
      userChoice: Promise.resolve({ outcome: "accepted" as const }),
    });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.state.kind).toBe("prompt");
    await act(async () => {
      await result.current.install();
    });
    expect(prompt).toHaveBeenCalledOnce();
    expect(result.current.state.kind).toBe("none");
  });

  it("hides itself after the app is installed", () => {
    const { result } = renderHook(() => useInstallPrompt());
    act(() => {
      window.dispatchEvent(new Event("appinstalled"));
    });
    expect(result.current.state.kind).toBe("none");
  });
});
