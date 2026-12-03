import { afterEach, describe, expect, it, vi } from "vitest";
import { inDesktopShell, openExternal } from "./desktop";

describe("openExternal", () => {
  it("requires an injected bridge, rather than a desktop-looking user agent or a partial global", () => {
    expect(inDesktopShell()).toBe(false);
    vi.stubGlobal("__TAURI__", { core: {} });
    expect(inDesktopShell()).toBe(false);
    vi.stubGlobal("__TAURI__", { core: { invoke: vi.fn() }, event: { listen: vi.fn() } });
    expect(inDesktopShell()).toBe(true);
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    vi.restoreAllMocks();
  });

  it("asks the shell to open the address in the default browser, since its web view drops window.open", () => {
    const invoke = vi.fn(() => Promise.resolve());
    (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
      core: { invoke },
      event: { listen: vi.fn() },
    };
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openExternal("https://cursor.example.org/login");
    expect(invoke).toHaveBeenCalledWith("plugin:opener|open_url", {
      url: "https://cursor.example.org/login",
    });
    expect(open).not.toHaveBeenCalled();
  });

  it("opens a new tab in a browser", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openExternal("https://cursor.example.org/login");
    expect(open).toHaveBeenCalledWith("https://cursor.example.org/login", "_blank", "noopener,noreferrer");
  });
});
