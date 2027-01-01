import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneralSettings } from "../settings/General";
import { marketing } from "../testing/fixtures";
import { renderPage } from "../testing/harness";

const space = { ...marketing, role: "admin" as const };

describe("the space icon picker", () => {
  beforeEach(() => window.localStorage.clear());

  const show = () =>
    renderPage(<GeneralSettings />, {
      space,
      tools: {
        "space.settings.get": () => ({ description: null }),
        "spaces.update": () => space,
      },
    });

  it("opens the emoji picker, filters by name and saves the chosen emoji with spaces.update", async () => {
    const { callTool } = show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    await user.type(screen.getByRole("searchbox", { name: "Search emoji" }), "rocket");
    expect(screen.getByRole("button", { name: "rocket" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "grinning face" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "rocket" }));
    expect(callTool).toHaveBeenCalledWith("spaces.update", { icon: "\u{1F680}" }, expect.anything());
  });

  it("finds screens by keyword and only shows tone choices for applicable searches", async () => {
    const { callTool } = show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    const search = screen.getByRole("searchbox");
    await user.type(search, "developer");
    expect(screen.getByRole("button", { name: "Medium skin tone" })).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, "screen");
    expect(screen.getByRole("button", { name: "desktop computer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /skin tone/ })).not.toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(callTool).toHaveBeenCalledWith("spaces.update", { icon: "🖥️" }, expect.anything());
  });

  it("says when nothing matches, and picks the first hit on Enter", async () => {
    const { callTool } = show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    const search = screen.getByRole("searchbox", { name: "Search emoji" });
    await user.type(search, "zzzz");
    expect(screen.getByText(/No emoji match/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /skin tone/ })).not.toBeInTheDocument();
    await user.clear(search);
    await user.type(search, "rocket{Enter}");
    expect(callTool).toHaveBeenCalledWith("spaces.update", { icon: "\u{1F680}" }, expect.anything());
  });

  it("moves between emoji with the arrow keys and remembers recent picks", async () => {
    show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    await user.type(screen.getByRole("searchbox", { name: "Search emoji" }), "rocket");
    await user.click(screen.getByRole("button", { name: "rocket" }));
    expect(JSON.parse(window.localStorage.getItem("turnpanel.ui.recent-emoji") ?? "[]")).toEqual([
      "\u{1F680}",
    ]);
    await user.click(screen.getByRole("button", { name: "More emoji" }));
    expect(screen.getByRole("tab", { name: "Recent" })).toHaveAttribute("aria-selected", "true");
    await user.click(screen.getByRole("tab", { name: "Smileys & Emotion" }));
    await user.click(screen.getByRole("searchbox", { name: "Search emoji" }));
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("button", { name: "grinning face" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("button", { name: "grinning face with big eyes" })).toHaveFocus();
  });

  it("applies the chosen skin tone to the emoji it picks and remembers the tone", async () => {
    const { callTool } = show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    await user.click(screen.getByRole("button", { name: "Medium skin tone" }));
    expect(window.localStorage.getItem("turnpanel.ui.emoji-skin-tone")).toBe("medium");
    await user.type(screen.getByRole("searchbox", { name: "Search emoji" }), "waving hand");
    await user.click(screen.getByRole("button", { name: "waving hand" }));
    expect(callTool).toHaveBeenCalledWith("spaces.update", { icon: "\u{1F44B}\u{1F3FD}" }, expect.anything());
  });

  it("lists every match for a search instead of cutting it off", async () => {
    show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    await user.type(screen.getByRole("searchbox", { name: "Search emoji" }), "e");
    expect(document.querySelectorAll("button[data-emoji]").length).toBeGreaterThan(500);
    expect(screen.queryByText(/Keep typing to narrow/)).not.toBeInTheDocument();
  });

  it("offers flags and families, and picks a long sequence whole", async () => {
    const { callTool } = show();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "More emoji" }));
    await user.type(screen.getByRole("searchbox", { name: "Search emoji" }), "flag: England");
    await user.click(screen.getByRole("button", { name: "flag: England" }));
    expect(callTool).toHaveBeenCalledWith(
      "spaces.update",
      { icon: "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}" },
      expect.anything(),
    );
  });

  it("keeps a typed multi-codepoint emoji whole and lets a new one replace it", async () => {
    show();
    const user = userEvent.setup();
    const field = (await screen.findByLabelText("Icon")) as HTMLInputElement;
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    await user.click(field);
    await user.paste(family);
    expect(field.value).toBe(family);
    await user.paste("\u{1F680}");
    expect(field.value).toBe("\u{1F680}");
  });

  describe("in the desktop shell", () => {
    afterEach(() => {
      delete (window as unknown as { __TAURI__?: unknown }).__TAURI__;
    });
    const shell = (platform: string, panel: boolean) => {
      const invoke = vi.fn((command: string) =>
        Promise.resolve(command === "shell_info" ? { version: "1", platform } : panel),
      );
      (window as unknown as { __TAURI__: unknown }).__TAURI__ = {
        core: { invoke },
        event: { listen: vi.fn() },
      };
      return invoke;
    };

    it("opens the system emoji panel with the icon field focused, and keeps Browse all for the in-app picker", async () => {
      const invoke = shell("macos", true);
      show();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Browse all" }));
      expect(screen.getByRole("searchbox", { name: "Search emoji" })).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Browse all" }));
      await user.click(screen.getByRole("button", { name: "More emoji" }));
      expect(invoke).toHaveBeenCalledWith("show_emoji_panel");
      expect(screen.getByLabelText("Icon")).toHaveFocus();
      expect(screen.queryByRole("searchbox", { name: "Search emoji" })).not.toBeInTheDocument();
    });

    it("falls back to the in-app picker when the shell has no panel", async () => {
      shell("windows", false);
      show();
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "More emoji" }));
      expect(await screen.findByRole("searchbox", { name: "Search emoji" })).toBeInTheDocument();
    });

    it("offers no Browse all on Linux, where More emoji is the in-app picker", async () => {
      shell("linux", false);
      show();
      await screen.findByRole("button", { name: "More emoji" });
      expect(screen.queryByRole("button", { name: "Browse all" })).not.toBeInTheDocument();
    });
  });
});
