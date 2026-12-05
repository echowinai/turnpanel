import { useCallback, useEffect, useState } from "react";

/** What the person chose. "system" follows the operating system and leaves `data-theme` off. */
export type ThemeChoice = "system" | "light" | "dark";

const THEME_KEY = "turnpanel.ui.theme";
const CHANGED = "turnpanel:theme-choice";

/** Browser chrome colours per theme (the Prism Substrate rail and frame tokens in index.css, as sRGB). */
const CHROME = { light: "#e9eef8", dark: "#000000" } as const;
const CANVAS = { light: "#f2f5fc", dark: "#101010" } as const;
/** One manifest per theme, so an installed app's window chrome follows the theme (v1 did the same). */
const MANIFEST = { light: "/manifest.webmanifest", dark: "/manifest-dark.webmanifest" } as const;

const isChoice = (v: unknown): v is ThemeChoice => v === "system" || v === "light" || v === "dark";

function systemDark(): boolean {
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

function current(): "light" | "dark" {
  const pinned = document.documentElement.dataset.theme;
  if (pinned === "light" || pinned === "dark") return pinned;
  return systemDark() ? "dark" : "light";
}

/** The saved choice in this browser; defaults to Obsidian "dark" when nothing is saved or storage is blocked. */
export function savedThemeChoice(): ThemeChoice {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    return isChoice(saved) ? saved : "dark";
  } catch {
    return "dark";
  }
}

/** Points the browser's chrome (theme-color, manifest, status bar) at the theme that is showing. */
function syncChrome(): void {
  const dark = current() === "dark";
  const head = document.head;
  if (!head) return;
  const metas = head.querySelectorAll('meta[name="theme-color"]');
  for (const meta of metas) {
    // The two media-scoped metas from index.html would fight a pinned theme, so they all say the same.
    meta.removeAttribute("media");
    meta.setAttribute("content", dark ? CHROME.dark : CHROME.light);
  }
  const link = head.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  const href = dark ? MANIFEST.dark : MANIFEST.light;
  if (link && link.getAttribute("href") !== href) link.setAttribute("href", href);
  document.documentElement.style.backgroundColor = dark ? CANVAS.dark : CANVAS.light;
}

let systemListener: (() => void) | null = null;

/** Shows a choice now. "system" removes the pin so the stylesheet's prefers-color-scheme rules decide. */
function show(choice: ThemeChoice): void {
  const root = document.documentElement;
  if (choice === "system") delete root.dataset.theme;
  else root.dataset.theme = choice;
  syncChrome();
  const query = window.matchMedia?.("(prefers-color-scheme: dark)");
  if (systemListener) query?.removeEventListener("change", systemListener);
  systemListener = choice === "system" ? syncChrome : null;
  if (systemListener) query?.addEventListener("change", systemListener);
}

/** Pin the theme the person chose last time, if any; otherwise the operating system decides. */
export function applySavedTheme(): void {
  show(savedThemeChoice());
}

/** Choose System, Light or Dark and remember it in this browser. */
export function setThemeChoice(choice: ThemeChoice): void {
  show(choice);
  try {
    window.localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Not remembered; it still applies for this visit.
  }
  window.dispatchEvent(new Event(CHANGED));
}

/** Switch between light and dark (the palette action), pinning the opposite of what shows now. */
export function toggleTheme(): void {
  setThemeChoice(current() === "dark" ? "light" : "dark");
}

/** The chosen setting and a way to change it. */
export function useThemeChoice(): [ThemeChoice, (choice: ThemeChoice) => void] {
  const [choice, setChoice] = useState<ThemeChoice>(savedThemeChoice);
  useEffect(() => {
    const update = () => setChoice(savedThemeChoice());
    window.addEventListener(CHANGED, update);
    return () => window.removeEventListener(CHANGED, update);
  }, []);
  return [choice, useCallback((next: ThemeChoice) => setThemeChoice(next), [])];
}

/** The theme the page is showing: a pinned `data-theme`, else the operating system's choice. */
export function useTheme(): "light" | "dark" {
  const [theme, setTheme] = useState(current);
  useEffect(() => {
    const query = window.matchMedia?.("(prefers-color-scheme: dark)");
    const update = () => setTheme(current());
    query?.addEventListener("change", update);
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      query?.removeEventListener("change", update);
      observer.disconnect();
    };
  }, []);
  return theme;
}
