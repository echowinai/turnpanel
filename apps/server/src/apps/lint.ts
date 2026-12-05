/**
 * The part of the design lint that needs no browser (apps.md §4): it reads the app's own CSS and JSX. It checks
 * the laws and the states every app needs (an empty state, a failure shown), not the style. Accessibility
 * findings block install; style findings are warnings that need a stated reason. Findings that need a rendered page (contrast, touch targets, overflow) come from the renderer when
 * one is available.
 */
export interface LintFinding {
  rule: string;
  message: string;
  blocking: boolean;
}

export interface LintFile {
  path: string;
  text: string;
}

const TRIM = 90;

const SKILL = "Use the tokens in the build-apps skill.";
const FLICKER = 'See "Updates without flicker" in the build-apps skill.';
const COLOUR_LITERAL = /(?<=:[^;{}]*)#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/g;
const COLOUR_NAMES =
  "black|white|red|green|blue|yellow|orange|purple|pink|gray|grey|brown|cyan|magenta|teal|navy|indigo|violet|gold|silver|lime|maroon|olive|aqua|coral|crimson|tomato";
const NAMED_COLOUR = new RegExp(
  `(?<![\\w-])(?:color|background(?:-color)?|border(?:-\\w+)?-color|outline-color|fill|stroke)\\s*:\\s*(?:${COLOUR_NAMES})\\s*[;}]`,
  "gi",
);
const JSX_COLOUR = new RegExp(
  `(?:style=\\{\\{[^}]*\\b(?:color|background|backgroundColor|borderColor|fill|stroke)\\s*:\\s*|\\b(?:fill|stroke|stopColor)=)["'\`](?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch)\\([^"'\`]*|(?:${COLOUR_NAMES}))["'\`]`,
  "g",
);
const VIEWPORT_WIDTH_MESSAGE =
  "makes something as wide as the viewport (vw). That width includes the scrollbar and ignores the page's padding, so the page scrolls sideways. Leave a block at its natural width or use 100%.";
const OFF_TOKEN_FONT =
  /(?<![\w-])font-family\s*:\s*(?![^;}]*var\(--tp-font-)(?!\s*(?:inherit|initial|unset)\b)[^;}]+/g;

function line(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

export function lintSource(files: readonly LintFile[]): LintFinding[] {
  const findings: LintFinding[] = [];
  const add = (rule: string, path: string, text: string, index: number, message: string, blocking: boolean) =>
    findings.push({ rule, blocking, message: `${path}:${line(text, index)} ${message}` });

  for (const { path, text } of files) {
    if (/\.css$/i.test(path)) {
      for (const m of text.matchAll(/(linear|radial|conic)-gradient\(/g)) {
        add(
          "gradient",
          path,
          text,
          m.index ?? 0,
          "writes a raw gradient. Use var(--tp-prism-btn) or var(--tp-prism-line) from the build-apps skill instead of custom gradients.",
          false,
        );
      }
      for (const m of text.matchAll(/(?:box|text)-shadow\s*:\s*(?!none)[^;}]+/g)) {
        add(
          "shadow",
          path,
          text,
          m.index ?? 0,
          `casts a custom shadow (${m[0].slice(0, TRIM)}). Let base Prism tokens and 1px var(--tp-color-line) hairlines carry depth.`,
          false,
        );
      }
      for (const m of text.matchAll(/font-size\s*:\s*(\d*\.?\d+)px/g)) {
        if (Number(m[1]) < 12) {
          add("small-text", path, text, m.index ?? 0, `sets text at ${m[1]}px. Text is at least 12px.`, true);
        }
      }
      for (const m of text.matchAll(COLOUR_LITERAL)) {
        add(
          "off-token-colour",
          path,
          text,
          m.index ?? 0,
          `hard-codes a colour (${m[0].slice(0, TRIM)}). ${SKILL} Colours come from var(--tp-color-*), so light and dark both work.`,
          false,
        );
      }
      for (const m of text.matchAll(NAMED_COLOUR)) {
        add(
          "off-token-colour",
          path,
          text,
          m.index ?? 0,
          `uses a named colour (${m[0].replace(/\s*[;}]$/, "")}). ${SKILL} Colours come from var(--tp-color-*).`,
          false,
        );
      }
      for (const m of text.matchAll(OFF_TOKEN_FONT)) {
        add(
          "off-token-font",
          path,
          text,
          m.index ?? 0,
          `sets ${m[0].slice(0, TRIM)}. Fonts are var(--tp-font-sans), var(--tp-font-display) or var(--tp-font-mono); nothing loads from the network. ${SKILL}`,
          false,
        );
      }
      for (const m of text.matchAll(/@import\b|url\(\s*["']?(?:https?:)?\/\//g)) {
        add(
          "network",
          path,
          text,
          m.index ?? 0,
          "loads something from the network. Apps run offline and sandboxed: inline it or leave it out.",
          false,
        );
      }
      for (const m of text.matchAll(
        /(?<![\w-])(?:min-)?(?:width|inline-size)\s*:\s*[^;}]*\b\d*\.?\d+vw\b/g,
      )) {
        add("viewport-width", path, text, m.index ?? 0, VIEWPORT_WIDTH_MESSAGE, false);
      }
      for (const m of text.matchAll(/(?<![\w-])outline\s*:\s*(?:none|0)\s*[;}]/g)) {
        add(
          "focus",
          path,
          text,
          m.index ?? 0,
          "removes the focus outline. Keep a visible focus ring for keyboard users.",
          true,
        );
      }
      for (const m of text.matchAll(/([^{}]*\btp-icon\b(?!-)[^{}]*)\{([^}]*)\}/g)) {
        for (const size of (m[2] ?? "").matchAll(/(?<![\w-])(?:width|height)\s*:\s*(\d*\.?\d+)px/g)) {
          if (!ICON_SIZES.has(Number(size[1]))) {
            add("icon-size", path, text, m.index ?? 0, offScale(`${size[1]}px`), false);
          }
        }
      }
    }
    if (/\.(jsx|tsx|js)$/.test(path)) {
      for (const m of text.matchAll(/<img\b(?![^>]*\balt\s*=)[^>]*>/g)) {
        add(
          "image-alt",
          path,
          text,
          m.index ?? 0,
          "has an image without alt text. Add alt (empty alt for a decorative image).",
          true,
        );
      }
      for (const m of text.matchAll(/<button\b[^>]*>\s*<\/button>/g)) {
        add(
          "unnamed-control",
          path,
          text,
          m.index ?? 0,
          "has a button with no content or name. Give it a label.",
          true,
        );
      }
      for (const m of text.matchAll(JSX_COLOUR)) {
        add(
          "off-token-colour",
          path,
          text,
          m.index ?? 0,
          `hard-codes a colour (${m[0].slice(-TRIM)}). ${SKILL} In JSX use var(--tp-color-*) or a class.`,
          false,
        );
      }
      for (const m of text.matchAll(/fontFamily\s*:\s*["'`](?![^"'`]*var\(--tp-font-)/g)) {
        add(
          "off-token-font",
          path,
          text,
          m.index ?? 0,
          `sets a font family outside the tokens. Use var(--tp-font-sans), var(--tp-font-display) or var(--tp-font-mono). ${SKILL}`,
          false,
        );
      }
      for (const m of text.matchAll(/\b(?:fetch|import)\(\s*["'`]https?:|\b(?:src|href)=["']https?:/g)) {
        add(
          "network",
          path,
          text,
          m.index ?? 0,
          "reaches for the network. Apps run offline and sandboxed: use the app's own database and storage.",
          false,
        );
      }
      for (const m of text.matchAll(/<(?:linearGradient|radialGradient)\b/g)) {
        add(
          "gradient",
          path,
          text,
          m.index ?? 0,
          "uses an SVG gradient. Use Prism Substrate tokens (var(--tp-color-*)) instead.",
          false,
        );
      }
      for (const m of text.matchAll(/style=\{\{[^}]*(?:boxShadow|textShadow)\s*:/g)) {
        add(
          "shadow",
          path,
          text,
          m.index ?? 0,
          "casts a shadow in an inline style. Let Prism Substrate tone and 1px var(--tp-color-line) hairlines carry depth.",
          false,
        );
      }
      for (const m of text.matchAll(
        /style=\{\{[^}]*\b(?:minWidth|width|inlineSize)\s*:\s*["'`][^"'`]*\b\d*\.?\d+vw\b/g,
      )) {
        add("viewport-width", path, text, m.index ?? 0, VIEWPORT_WIDTH_MESSAGE, false);
      }
      for (const m of text.matchAll(/\bkey=\{\s*(?:Math\.random\(\)|crypto\.randomUUID\(\))[^}]*\}/g)) {
        add(
          "flicker",
          path,
          text,
          m.index ?? 0,
          `keys a list at random (${m[0]}). Every render then rebuilds each row, losing its focus and input: key by a stable id such as the row's id. ${FLICKER}`,
          false,
        );
      }
      for (const m of text.matchAll(/\.(?:innerHTML|outerHTML)\s*=(?!=)/g)) {
        add(
          "flicker",
          path,
          text,
          m.index ?? 0,
          `replaces the page's HTML (${m[0].trim()}). Each update then rebuilds it, so it flashes and drops focus, scroll and typed text: render elements and let React change what differs. ${FLICKER}`,
          false,
        );
      }
      for (const m of text.matchAll(/style=\{\{[^}]*fontSize\s*:\s*(\d+)\b/g)) {
        if (Number(m[1]) < 12) {
          add("small-text", path, text, m.index ?? 0, `sets text at ${m[1]}px. Text is at least 12px.`, true);
        }
      }
      for (const m of text.matchAll(/\blorem ipsum\b|\bdolor sit amet\b/gi)) {
        add(
          "placeholder-copy",
          path,
          text,
          m.index ?? 0,
          `shows filler text (${m[0]}). Use realistic content that fits what the app is for. ${CRAFT}`,
          false,
        );
      }
      findings.push(...lintAnchors(path, text));
    }
  }
  findings.push(...lintStates(files));
  return findings;
}

const CRAFT = 'See "Craft" in the build-apps skill.';
const ANCHORS = 'See "Visual anchors" in the build-apps skill.';
const ICON_SIZES = new Set([16, 20, 24]);
const offScale = (size: string) =>
  `draws an icon at ${size}. Icons come in 16, 20 and 24px so they line up in one column and match each other: use the nearest. ${ANCHORS}`;
/** An opening tag whose attributes may hold JSX expressions (`onClick={() => remove(row)}`), up to two levels of braces. */
const ATTRS = String.raw`(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*`;
const HOLDER = new RegExp(
  String.raw`<(button|h[1-6])\b(${ATTRS})>([\s\S]*?)<\/\1>|<(?!button\b)(\w+)\b(${ATTRS}\b(?:data-tone=["']error["']|role=["']alert["'])${ATTRS})>([\s\S]*?)<\/\4>`,
  "g",
);
/** One emoji, with its variation selector, skin tone and joined parts. Not the text symbols ©, ® and ™. */
const EMOJI =
  /(?![\u00a9\u00ae\u2122])\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier}|\u200d\p{Extended_Pictographic})*/gu;
const NAMED = /\baria-label(?:ledby)?\s*=|\btitle\s*=/;
const ICON_TAG = new RegExp(String.raw`<Icon\b${ATTRS}\/?>|<svg\b${ATTRS}>[\s\S]*?<\/svg>`, "g");
const SVG = new RegExp(String.raw`<svg\b(${ATTRS})>`, "g");
const attr = (attrs: string, name: string) =>
  new RegExp(
    String.raw`(?<![\w-])${name}\s*=\s*(?:["'\`]([^"'\`]*)["'\`]|\{\s*["'\`]?([^}"'\`]*)["'\`]?\s*\})`,
  ).exec(attrs);

/**
 * Icons and emoji as visual anchors (the skill's "Visual anchors"): an emoji or an icon may anchor a control or a
 * heading, but never as the only carrier of meaning, never in an error, never several at once; icons share one size
 * scale and the colour of the text beside them.
 */
function lintAnchors(path: string, text: string): LintFinding[] {
  const out: LintFinding[] = [];
  const add = (rule: string, index: number, message: string, blocking = false) =>
    out.push({ rule, blocking, message: `${path}:${line(text, index)} ${message}` });
  const comments = /\{\s*\/\*[\s\S]*?\*\/\s*\}/g;

  for (const m of text.matchAll(HOLDER)) {
    const index = m.index ?? 0;
    const tag = m[1] ?? m[4] ?? "";
    const attrs = m[2] ?? m[5] ?? "";
    const inner = (m[3] ?? m[6] ?? "").replace(comments, "");
    // What people see: the content without nested tags' attributes.
    const visible = inner.replace(ICON_TAG, " ").replace(/<[^>]*>/g, " ");
    const emoji = [...visible.matchAll(EMOJI)].map((e) => e[0]);
    if (m[4]) {
      if (emoji.length > 0) {
        add(
          "emoji-in-error",
          index,
          `puts an emoji (${emoji[0]}) in an error. Errors are plain words that say what failed and how to fix it; the tone already marks it. ${ANCHORS}`,
        );
      }
      continue;
    }
    if (emoji.length > 1) {
      add(
        "several-emoji",
        index,
        `puts ${emoji.length} emoji (${emoji.join(" ")}) in one ${tag === "button" ? "button" : "heading"}. One emoji per item or heading at most, as an anchor beside the words. ${ANCHORS}`,
      );
    }
    if (tag !== "button" || NAMED.test(attrs)) continue;
    const words = visible.replace(EMOJI, "").replace(/\s|&nbsp;/g, "");
    if (words === "" && emoji.length > 0) {
      add(
        "emoji-only-control",
        index,
        `has a button labelled only by an emoji (${emoji[0]}). An emoji never carries the meaning alone: add the words, or an aria-label and a title that say what it does. ${ANCHORS}`,
      );
    } else if (words === "" && emoji.length === 0 && /<(?:svg|Icon)\b/.test(inner)) {
      const icons = [...inner.matchAll(ICON_TAG)].map((i) => i[0]);
      const named = icons.some((i) =>
        /<Icon\b/.test(i) ? /\blabel\s*=/.test(i) : /aria-label\s*=|<title\b/.test(i),
      );
      if (!named) {
        add(
          "unnamed-control",
          index,
          `has an icon-only button with no name. Give the button an aria-label (and a title for the tooltip) that says what it does. ${ANCHORS}`,
          true,
        );
      }
    }
  }

  for (const m of text.matchAll(/<Icon\b([^>]*?)\bsize\s*=\s*\{\s*(\d+)\s*\}/g)) {
    if (!ICON_SIZES.has(Number(m[2]))) add("icon-size", m.index ?? 0, offScale(`${m[2]}px`));
  }
  for (const m of text.matchAll(SVG)) {
    const attrs = m[1] ?? "";
    const from = (m.index ?? 0) + m[0].length;
    const inner = attrs.trimEnd().endsWith("/")
      ? ""
      : text.slice(from, Math.max(from, text.indexOf("</svg>", from)));
    const width = Number(attr(attrs, "width")?.slice(1).find(Boolean));
    const height = Number(attr(attrs, "height")?.slice(1).find(Boolean));
    const small = Math.max(width || 0, height || 0);
    const isIcon = /\btp-icon\b(?!-)/.test(attr(attrs, "className")?.[0] ?? "") || (small > 0 && small < 32);
    if (!isIcon) continue;
    const index = m.index ?? 0;
    for (const size of [width, height]) {
      if (size && !ICON_SIZES.has(size)) {
        add("icon-size", index, offScale(`${size}px`));
        break;
      }
    }
    const paint =
      /(?<![\w-])(?:fill|stroke)\s*(?:=\s*\{?\s*["'`]|:\s*["'`]?)\s*(?!currentColor\b|none\b|transparent\b|inherit\b)([^"'`};]+)/g;
    const colour = paint.exec(`${attrs} ${inner}`)?.[1];
    if (colour) {
      add(
        "icon-colour",
        index,
        `paints an icon ${colour.trim()}. Icons draw in currentColor (fill="none" stroke="currentColor"), so they take the colour of the words beside them and switch with the theme; to tint one, set color on it or its tile. ${ANCHORS}`,
      );
    }
  }
  return out;
}

const STATES = 'See "States" in the build-apps skill.';
const LOADS = /\buse(?:Db|Query|Live)\s*\(/;
const WRITES = /\bturnpanel\.(?:db\.exec|call)\s*\(/;
const RENDERS_LIST = /\.map\(\s*\(?[\w{},\s]*\)?\s*=>\s*\(?\s*<(?:li|tr|article|section|div|[A-Z]\w*)\b/;
const EMPTY_STATE = /tp-empty|\.length\s*={2,3}\s*0|!\s*[\w.?]+\.length\b|\.length\s*(?:>\s*0\s*)?(?:\?|&&)/;
const ERROR_STATE = /\bcatch\b|\berror\b|onError/;

/**
 * The states every data-backed app needs (the skill's "States" section): a list loaded from data says when it
 * is empty, and loads and writes show what went wrong when they fail. Heuristic and app-wide: any sign of the
 * state anywhere in the app's scripts is enough.
 */
function lintStates(files: readonly LintFile[]): LintFinding[] {
  const scripts = files.filter((f) => /\.(jsx|tsx|js)$/.test(f.path));
  const all = scripts.map((f) => f.text).join("\n");
  const at = (re: RegExp) => {
    for (const f of scripts) {
      const m = re.exec(f.text);
      if (m) return `${f.path}:${line(f.text, m.index)}`;
    }
    return null;
  };
  const out: LintFinding[] = [];
  const list = LOADS.test(all) ? at(RENDERS_LIST) : null;
  if (list && !EMPTY_STATE.test(all)) {
    out.push({
      rule: "missing-empty-state",
      blocking: false,
      message: `${list} renders a list from the app's data but never says when it is empty. Show a tp-empty line with the action that fills it. ${STATES}`,
    });
  }
  const data = at(LOADS) ?? at(WRITES);
  if (data && !ERROR_STATE.test(all)) {
    out.push({
      rule: "missing-error-state",
      blocking: false,
      message: `${data} loads or saves data but never shows a failure. Read the hook's error (or catch the write) and show a tp-notice with data-tone="error" that says what failed and offers a retry. ${STATES}`,
    });
  }
  return out;
}

/** A reminder, not a rule: tables that look like they hold one person's data in a space-shared database (apps.md §6). */
export function personLookingColumns(sql: string): string[] {
  const found = new Set<string>();
  for (const m of sql.matchAll(/\b(user_id|person_id|owner_id|email|password|phone|token|secret)\b/gi)) {
    if (m[1]) found.add(m[1].toLowerCase());
  }
  return [...found];
}
