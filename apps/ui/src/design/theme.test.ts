import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applySavedTheme, savedThemeChoice, setThemeChoice, toggleTheme } from "./theme";

beforeEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  document.head.innerHTML =
    '<meta name="theme-color" content="#000" media="(prefers-color-scheme: light)"><link rel="manifest" href="/manifest.webmanifest">';
});
afterEach(() => window.localStorage.clear());

describe("theme choice", () => {
  it("defaults to Obsidian Dark and pins dark theme", () => {
    expect(savedThemeChoice()).toBe("dark");
    applySavedTheme();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.head.querySelector('link[rel="manifest"]')?.getAttribute("href")).toBe(
      "/manifest-dark.webmanifest",
    );
    expect(document.head.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#000000");
  });

  it("pins Light (Luminous Pearl), remembers it, and swaps the manifest and theme colour", () => {
    setThemeChoice("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(savedThemeChoice()).toBe("light");
    expect(document.head.querySelector('link[rel="manifest"]')?.getAttribute("href")).toBe(
      "/manifest.webmanifest",
    );
    expect(document.head.querySelector('meta[name="theme-color"]')?.hasAttribute("media")).toBe(false);
    expect(document.head.querySelector('meta[name="theme-color"]')?.getAttribute("content")).toBe("#e9eef8");
  });

  it("choosing System removes the pin", () => {
    setThemeChoice("light");
    setThemeChoice("system");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(savedThemeChoice()).toBe("system");
  });

  it("toggle pins the opposite of what shows", () => {
    setThemeChoice("light");
    toggleTheme();
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("ignores a saved value it doesn't know and falls back to Obsidian Dark", () => {
    window.localStorage.setItem("turnpanel.ui.theme", "sepia");
    expect(savedThemeChoice()).toBe("dark");
  });
});
