import type { ITheme } from "@xterm/xterm";

/** IBM Plex Mono first (design.md: readouts are Plex Mono), then glyph fallbacks for braille, box drawing and emoji. */
export const TERMINAL_FONT_FAMILY =
  '"IBM Plex Mono", ui-monospace, Menlo, "Apple Symbols", "Segoe UI Symbol", "Segoe UI Emoji", monospace';

/** Which design token each part of the terminal takes, per theme. The ANSI colours come from the swatch tokens. */
const TOKENS: Record<"light" | "dark", Partial<Record<keyof ITheme & string, string>>> = {
  light: {
    background: "well",
    foreground: "ink",
    cursor: "accent-deep",
    cursorAccent: "well",
    selectionBackground: "primary",
    black: "ink",
    red: "error-ink",
    green: "swatch-mint-ink",
    yellow: "swatch-amber-ink",
    blue: "swatch-azure-ink",
    magenta: "swatch-violet-ink",
    cyan: "accent-deep",
    white: "ink-subtle",
    brightBlack: "ink-muted",
    brightRed: "error",
    brightGreen: "swatch-mint",
    brightYellow: "warning",
    brightBlue: "swatch-azure",
    brightMagenta: "swatch-violet",
    brightCyan: "sky",
    brightWhite: "ink-subtle",
  },
  dark: {
    background: "well",
    foreground: "ink",
    cursor: "accent",
    cursorAccent: "well",
    selectionBackground: "primary",
    black: "line",
    red: "error",
    green: "swatch-mint",
    yellow: "swatch-amber",
    blue: "swatch-azure",
    magenta: "swatch-violet",
    cyan: "sky",
    white: "ink-muted",
    brightBlack: "ink-subtle",
    brightRed: "error-ink",
    brightGreen: "swatch-mint-ink",
    brightYellow: "swatch-amber-ink",
    brightBlue: "swatch-azure-ink",
    brightMagenta: "swatch-violet-ink",
    brightCyan: "accent",
    brightWhite: "ink",
  },
};

/** Used where the page can't resolve a token (tests, a browser without canvas). Matches Obsidian dark tokens. */
const FALLBACK: ITheme = {
  background: "#242424",
  foreground: "#f0f0f0",
  cursor: "#4be8d2",
  selectionBackground: "#58c4ff4d",
};

let canvasContext: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour (oklch, light-dark, color()) as `#rrggbb`, by painting one pixel. xterm only reads hex and rgb. */
function toHex(css: string): string | null {
  if (canvasContext === undefined) {
    // jsdom has no canvas and says so loudly; there is nothing to resolve there.
    if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent)) canvasContext = null;
    else {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      canvasContext = canvas.getContext("2d", { willReadFrequently: true });
    }
  }
  const ctx = canvasContext;
  if (!ctx) return null;
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = "#000";
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

export function currentTheme(): "light" | "dark" {
  const pinned = document.documentElement.dataset.theme;
  if (pinned === "light" || pinned === "dark") return pinned;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** The xterm theme for what the page shows now, read from the design tokens on `:root`. */
export function terminalTheme(): ITheme {
  const mode = currentTheme();
  const probe = document.createElement("span");
  probe.style.display = "none";
  document.body.append(probe);
  const out: Record<string, string> = {};
  try {
    for (const [part, token] of Object.entries(TOKENS[mode])) {
      probe.style.color = `var(--color-${token})`;
      const hex = toHex(getComputedStyle(probe).color);
      if (!hex) return FALLBACK;
      out[part] = hex;
    }
  } finally {
    probe.remove();
  }
  // About 30% of the primary, so a selection reads under every ink.
  out.selectionBackground = `${out.selectionBackground}4d`;
  return out as ITheme;
}

/** Calls `listener` whenever the page switches between light and dark. Returns the stop function. */
export function onThemeChange(listener: () => void): () => void {
  const query = window.matchMedia?.("(prefers-color-scheme: dark)");
  query?.addEventListener?.("change", listener);
  const observer = new MutationObserver(listener);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => {
    query?.removeEventListener?.("change", listener);
    observer.disconnect();
  };
}
