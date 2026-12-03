import type { Surface } from "./surface.js";
import { hrefSchema, routeSchema, spacePathSchema } from "./units.js";

/**
 * Inline tags in an assistant's Markdown (surfaces.md §1). Small, fixed and forgiving: a tag's text is plain text
 * (Markdown characters in it are shown as they are), attributes take double or single quotes, tags never nest, and
 * tags inside code are code. A `<button>` whose target can't be used is still a button, drawn inert with the reason,
 * so the person never sees the markup. The UI parses; the result is the same surface document `ui.show` produces.
 */

export type InlineTag =
  | {
      tag: "button";
      label: string;
      /** Null when the tag's target couldn't be used; `problem` says why and the button is inert. */
      target: { href: string } | { path: string } | { route: string } | null;
      problem?: string;
    }
  | { tag: "options"; options: string[] }
  | { tag: "image"; path: string; caption: string }
  | { tag: "video"; path: string }
  | { tag: "app"; appId: string; view?: string }
  | {
      tag: "action";
      id: string;
      /** Absent: the action's own label. */
      label?: string;
      params: Record<string, string>;
      /** The tag's params couldn't be read; the button is drawn inert with this. */
      problem?: string;
    };

export type InlineSegment = { kind: "text"; text: string } | { kind: "tag"; tag: InlineTag; source: string };

const MAX_LABEL = 120;
const MAX_OPTION = 80;

function attrs(source: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const re = /\s*([a-z][a-z-]*)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/y;
  let at = 0;
  const text = source.trimEnd();
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m || m[1] === undefined) return undefined;
    out[m[1]] = m[2] ?? m[3] ?? "";
    at = re.lastIndex;
  }
  return out;
}

/** An `<action>` tag's attributes: camelCase names (they are params), and single quotes so `params` can hold JSON. */
function looseAttrs(source: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const re = /\s*([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/y;
  let at = 0;
  const text = source.trimEnd();
  while (at < text.length) {
    re.lastIndex = at;
    const m = re.exec(text);
    if (!m || m[1] === undefined) return undefined;
    out[m[1]] = m[2] ?? m[3] ?? "";
    at = re.lastIndex;
  }
  return out;
}

/**
 * A tag's text, shown as written: underscores in a file name or brackets in a title are fine (ticket: buttons
 * shown as markup). Only its length is bounded; a longer one is cut short rather than refused.
 */
function plain(s: string, max: number): string | undefined {
  const text = s.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}\u2026`;
}

const NO_TARGET = 'A button needs one target: href="https://…", path="…" or route="/…".';

function buttonTag(attributes: string, label: string): InlineTag | undefined {
  const text = plain(label, MAX_LABEL);
  if (!text) return undefined;
  const inert = (problem: string): InlineTag => ({ tag: "button", label: text, target: null, problem });
  const a = attrs(attributes);
  if (!a) return inert("The button's attributes couldn't be read.");
  const keys = Object.keys(a);
  if (keys.length !== 1) return inert(NO_TARGET);
  const check = (r: { success: boolean; error?: { issues: { message: string }[] } }) =>
    r.error?.issues[0]?.message ?? "That target can't be used.";
  if (a.href !== undefined) {
    const r = hrefSchema.safeParse(a.href);
    return r.success ? { tag: "button", label: text, target: { href: r.data } } : inert(check(r));
  }
  if (a.path !== undefined) {
    const r = spacePathSchema.safeParse(a.path);
    return r.success ? { tag: "button", label: text, target: { path: r.data } } : inert(check(r));
  }
  if (a.route !== undefined) {
    const r = routeSchema.safeParse(a.route);
    return r.success ? { tag: "button", label: text, target: { route: r.data } } : inert(check(r));
  }
  return inert(NO_TARGET);
}

function optionsTag(inner: string): InlineTag | undefined {
  const options: string[] = [];
  const re = /<option>([^<>]*)<\/option>/g;
  let m: RegExpExecArray | null = re.exec(inner);
  let last = 0;
  while (m) {
    if (inner.slice(last, m.index).trim() !== "") return undefined;
    const value = (m[1] ?? "").trim();
    if (!value || value.length > MAX_OPTION) return undefined;
    options.push(value);
    last = m.index + m[0].length;
    m = re.exec(inner);
  }
  if (inner.slice(last).trim() !== "") return undefined;
  // "2 to 4 reply chips": anything else is text, so a long list never becomes a wall of chips.
  return options.length >= 2 && options.length <= 4 ? { tag: "options", options } : undefined;
}

function imageTag(attributes: string, caption: string): InlineTag | undefined {
  const a = attrs(attributes);
  if (!a || Object.keys(a).length !== 1 || a.path === undefined) return undefined;
  if (!spacePathSchema.safeParse(a.path).success) return undefined;
  return { tag: "image", path: a.path, caption: plain(caption, 200) ?? "" };
}

function videoTag(attributes: string): InlineTag | undefined {
  const a = attrs(attributes);
  if (!a || Object.keys(a).length !== 1 || a.path === undefined) return undefined;
  return spacePathSchema.safeParse(a.path).success ? { tag: "video", path: a.path } : undefined;
}

function appTag(attributes: string): InlineTag | undefined {
  const a = attrs(attributes);
  if (!a || a.id === undefined || !/^app_[0-9a-z]{26}$|^[a-z][a-z0-9-]{0,63}$/.test(a.id)) return undefined;
  if (Object.keys(a).some((k) => k !== "id" && k !== "view")) return undefined;
  if (a.view !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(a.view)) return undefined;
  return { tag: "app", appId: a.id, ...(a.view !== undefined ? { view: a.view } : {}) };
}

const ACTION_ID = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)*$/;
const MAX_PARAMS = 12;

/**
 * `<action id="spaces.new" label="Create a space" />`, or with the label between `<action …>` and `</action>`
 * (actions.md section 3). Params are the other attributes, or JSON in `params`; attributes win. Whether the id
 * exists and the params fit is the UI's to say, so a tag with a well-formed id is always a button.
 */
function actionTag(attributes: string, inner: string | undefined): InlineTag | undefined {
  const a = looseAttrs(attributes);
  if (!a || a.id === undefined || a.id.length > 100 || !ACTION_ID.test(a.id)) return undefined;
  const text = plain(a.label ?? inner ?? "", MAX_LABEL);
  const params: Record<string, string> = {};
  let problem: string | undefined;
  if (a.params !== undefined) {
    try {
      const parsed: unknown = JSON.parse(a.params);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v !== "string") throw new Error("not a string");
        params[k] = v;
      }
    } catch {
      problem = 'The params aren\'t a JSON object of strings, like params=\'{"section": "people"}\'.';
    }
  }
  for (const [k, v] of Object.entries(a)) if (k !== "id" && k !== "label" && k !== "params") params[k] = v;
  if (Object.keys(params).length > MAX_PARAMS) problem = "Too many params.";
  return {
    tag: "action",
    id: a.id,
    ...(text ? { label: text } : {}),
    params,
    ...(problem ? { problem } : {}),
  };
}

const TAG_PATTERN =
  /<options>[\s\S]*?<\/options>|<button(?:\s+[^<>]*)?>[^<>]*<\/button>|<image\s+[^<>]*>[^<>]*<\/image>|<video\s+[^<>]*?\/>|<app\s+[^<>]*?\/>|<action\s+[^<>]*?\/>|<action\s+[^<>]*>[^<>]*<\/action>/g;

function parseTag(source: string): InlineTag | undefined {
  const options = /^<options>([\s\S]*)<\/options>$/.exec(source);
  if (options) return optionsTag(options[1] ?? "");
  const button = /^<button(?:\s+([^<>]*))?>([^<>]*)<\/button>$/.exec(source);
  if (button) return buttonTag(button[1] ?? "", button[2] ?? "");
  const image = /^<image\s+([^<>]*)>([^<>]*)<\/image>$/.exec(source);
  if (image) return imageTag(image[1] ?? "", image[2] ?? "");
  const video = /^<video\s+([^<>]*?)\/>$/.exec(source);
  if (video) return videoTag(video[1] ?? "");
  const app = /^<app\s+([^<>]*?)\/>$/.exec(source);
  if (app) return appTag(app[1] ?? "");
  const closed = /^<action\s+([^<>]*?)\/>$/.exec(source);
  if (closed) return actionTag(closed[1] ?? "", undefined);
  const paired = /^<action\s+([^<>]*)>([^<>]*)<\/action>$/.exec(source);
  if (paired) return actionTag(paired[1] ?? "", paired[2] ?? "");
  return undefined;
}

/** Splits Markdown into code (left alone) and prose (scanned for tags). */
function splitCode(markdown: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; text: string }[] = [];
  const re = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
  let last = 0;
  let m: RegExpExecArray | null = re.exec(markdown);
  while (m) {
    if (m.index > last) parts.push({ code: false, text: markdown.slice(last, m.index) });
    parts.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
    m = re.exec(markdown);
  }
  if (last < markdown.length) parts.push({ code: false, text: markdown.slice(last) });
  return parts;
}

export function parseInlineTags(markdown: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments.at(-1);
    if (prev?.kind === "text") prev.text += text;
    else segments.push({ kind: "text", text });
  };
  for (const part of splitCode(markdown)) {
    if (part.code) {
      pushText(part.text);
      continue;
    }
    let last = 0;
    TAG_PATTERN.lastIndex = 0;
    let m: RegExpExecArray | null = TAG_PATTERN.exec(part.text);
    while (m) {
      pushText(part.text.slice(last, m.index));
      const tag = parseTag(m[0]);
      if (tag) segments.push({ kind: "tag", tag, source: m[0] });
      else pushText(m[0]);
      last = m.index + m[0].length;
      m = TAG_PATTERN.exec(part.text);
    }
    pushText(part.text.slice(last));
  }
  return segments;
}

/**
 * A tag's text is literal: a surface string starting with `$` would read from `data`, so `$5 plan` is written
 * `$$5 plan` (surfaces.md §2).
 */
function literal<T>(value: T): T {
  if (typeof value === "string") return (value.startsWith("$") ? `$${value}` : value) as T;
  if (Array.isArray(value)) return value.map(literal) as T;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, literal(v)])) as T;
  return value;
}

/** The surface an inline tag stands for, so tags and `ui.show` render through one path. */
export function tagToSurface(tag: InlineTag): Surface {
  const surface = tagSurface(tag);
  return { ...surface, root: literal(surface.root) };
}

function tagSurface(tag: InlineTag): Surface {
  switch (tag.tag) {
    case "button":
      return {
        version: 1,
        root: {
          type: "button",
          label: tag.label,
          ...tag.target,
          ...(tag.problem ? { problem: tag.problem } : {}),
        },
      };
    case "options":
      return {
        version: 1,
        root: {
          type: "choice",
          name: "reply",
          reply: true,
          options: tag.options.map((o) => ({ value: o, label: o })),
        },
      };
    case "image":
      return {
        version: 1,
        root: { type: "image", path: tag.path, alt: tag.caption || "Image", caption: tag.caption },
      };
    case "video":
      return { version: 1, root: { type: "video", path: tag.path } };
    case "app":
      return { version: 1, root: { type: "app", appId: tag.appId, ...(tag.view ? { view: tag.view } : {}) } };
    case "action":
      return {
        version: 1,
        root: {
          type: "button",
          label: tag.label ?? "",
          run: { id: tag.id, params: tag.params, ...(tag.problem ? { problem: tag.problem } : {}) },
        },
      };
  }
}
