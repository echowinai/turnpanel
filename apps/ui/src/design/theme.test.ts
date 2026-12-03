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
  it("defaults to System and leaves the page unpinned", () => {
    expect(savedThemeChoice()).toBe("system");
    applySavedTheme();
    expect(document.documentElement.dataset.theme).toBeUndefined();
  });

  it("pins Dark, remembers it, and swaps the manifest and theme colour", () => {
    setThemeChoice("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(savedThemeChoice()).toBe("dark");
    expect(document.head.querySelector('link[rel="manifest"]')?.getAttribute("href")).toBe(
      "/manifest-dark.webmanifest",
    );
    expect(document.head.querySelector('meta[name="theme-color"]')?.hasAttribute("media")).toBe(false);
  });

  it("going back to System removes the pin", () => {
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

  it("ignores a saved value it doesn't know", () => {
    window.localStorage.setItem("turnpanel.ui.theme", "sepia");
    expect(savedThemeChoice()).toBe("system");
  });
});
