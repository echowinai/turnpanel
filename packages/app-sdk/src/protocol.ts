/**
 * The bridge protocol between an app (in its sandboxed iframe) and the host page (apps.md §2). It is shared
 * by the SDK in the iframe and by the host's `AppFrame`, so the two sides can't drift.
 *
 * Handshake: the iframe posts `hello` to its parent. The host answers with `init` and transfers one end of a
 * `MessageChannel`; everything after that travels on the channel, so no other window can inject messages.
 */

export const PROTOCOL_VERSION = 1;

export const MOUNTS = ["inline", "page", "sidebar", "present", "print", "preview"] as const;
export type Mount = (typeof MOUNTS)[number];

export interface AppContext {
  appId: string;
  theme: "light" | "dark";
  mount: Mount;
  viewId: string | null;
  props: Record<string, unknown>;
  person: { displayName: string };
  /** The registry version the host implements (api.md). */
  sdkVersion: string;
}

/** Calls the host performs itself because they only make sense in a page. */
export const HOST_METHODS = [
  "nav.open",
  "present",
  "exitPresent",
  "exportPdf",
  "clipboard.write",
  "link.open",
  "job.check",
  "job.open",
  "job.embed",
] as const;
export type HostMethod = (typeof HOST_METHODS)[number];

/**
 * A job the app started, as `job.check` and `job.open` see it (apps.md §2). `available` and `archived` jobs open
 * (an archived one read-only, with Restore); a `missing` one was deleted and doesn't. A job the app didn't start is
 * refused with `forbidden` instead.
 */
export interface JobLink {
  jobId: string;
  state: "available" | "archived" | "missing";
  /** The job's title and status, when it still exists. */
  title?: string;
  status?: string;
}

export function isJobLink(v: unknown): v is JobLink {
  return (
    isObject(v) &&
    typeof v.jobId === "string" &&
    (v.state === "available" || v.state === "archived" || v.state === "missing")
  );
}

/**
 * The address `link.open` may take the person to, or null (apps.md §2): only absolute `https:` and `http:` URLs,
 * so `javascript:`, `data:`, `file:` and every other scheme stay blocked. Both sides check it: the SDK to fail
 * early and to leave other links alone, the host because an app's page can post anything.
 */
export function externalUrl(url: unknown): string | null {
  if (typeof url !== "string" || url.length > 2048) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * How an app shows a job's chat in its page (`job.embed`, apps.md §2). `readOnly` leaves out the message box;
 * `compact` leaves out the header and the composer's controls, for a small space.
 */
export interface EmbedOptions {
  readOnly?: boolean;
  compact?: boolean;
}

/** A box in the app's viewport, in CSS pixels. */
export interface EmbedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How many chats one app page may embed at once. */
export const MAX_EMBEDS = 4;

/**
 * The app asks the host for something. Every request has an `id`, answered by one `response`.
 *
 * `embed` says where an embedded job's chat (`job.embed`, by its `slot`) is in the app's viewport: `box` is the
 * element's box and `clip` the part of it that can be seen (inside the viewport and every scrolling ancestor), or
 * both null while it can't be seen. The host draws the chat there itself, over the frame. `unembed` removes it.
 */
export type AppToHost =
  | { type: "call"; id: number; tool: string; args: unknown }
  | { type: "host"; id: number; method: HostMethod; args: unknown }
  | { type: "subscribe"; topic: string }
  | { type: "unsubscribe"; topic: string }
  | { type: "resize"; height: number }
  | { type: "log"; level: "log" | "info" | "warn" | "error"; text: string; source?: "console" | "error" }
  | { type: "embed"; slot: string; box: EmbedBox | null; clip: EmbedBox | null }
  | { type: "unembed"; slot: string }
  | { type: "ready" };

export interface BridgeError {
  code: string;
  message: string;
}

export type HostToApp =
  | { type: "response"; id: number; ok: true; value: unknown }
  | { type: "response"; id: number; ok: false; error: BridgeError }
  | { type: "event"; topic: string; data: unknown }
  | { type: "context"; context: AppContext };

/** First message, iframe to parent, over `window.postMessage`. */
export interface Hello {
  type: "tp:hello";
  version: number;
  /**
   * The page sends `ready` on the channel once the app's first render is on screen, so the host keeps its loading
   * state until then. Pages built before it leave it out, and the host shows them when they have loaded.
   */
  ready?: true;
}

/** Second message, parent to iframe, carrying the channel's port. */
export interface Init {
  type: "tp:init";
  version: number;
  context: AppContext;
}

/**
 * A drawer swipe relayed out of the app's page by the host's own gesture script (served with every app page,
 * `apps/server/src/apps/gesture-relay.ts`), over `window.postMessage` like `hello`, never the channel: the app's
 * code doesn't send it. `x` and `y` are in the frame's viewport; `end` and `cancel` carry no position.
 */
export interface EdgeGesture {
  type: "tp:gesture";
  phase: "start" | "move" | "end" | "cancel";
  x: number;
  y: number;
}

/**
 * Parent to iframe: which sides have a drawer to swipe in (`left` by a rightward swipe, `right` by a leftward one,
 * from anywhere in the frame). Until told, neither has.
 */
export interface GestureSides {
  type: "tp:gesture-sides";
  left: boolean;
  right: boolean;
}

/**
 * A trackpad wheel event over the app's page, relayed by the host's gesture script while the frame is in the right
 * column, so a sideways swipe over the app can turn the column's pages. `appScrolls` says the app takes it itself.
 */
export interface RelayedWheel {
  type: "tp:wheel";
  deltaX: number;
  deltaY: number;
  appScrolls: boolean;
}

/** Parent to iframe: whether to relay wheel events (only while the frame is in the right column). */
export interface WheelRelay {
  type: "tp:wheel-relay";
  on: boolean;
}

/**
 * One of TurnPanel's own shortcuts pressed while focus was in the app's page, relayed by the host's key script
 * (`apps/server/src/apps/key-relay.ts`) over `window.postMessage`, never the channel. It carries what the shortcut
 * handler reads off a key event, and always a Command, Control or Alt key: plain typing is never relayed.
 */
export interface RelayedKey {
  type: "tp:shortcut";
  key: string;
  code: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** One chord the key script relays; `inInput` is whether it also does while a text field has focus. */
export interface ShortcutChord {
  binding: string;
  inInput: boolean;
  /** Relay from empty text fields too, preserving editing shortcuts in nonempty fields. */
  emptyInput?: boolean;
}

/** Parent to iframe: the shortcut chords to relay, and whether `Mod` means Command (a Mac) or Control. */
export interface ShortcutKeys {
  type: "tp:shortcut-keys";
  mac: boolean;
  chords: ShortcutChord[];
}

/**
 * Parent to iframe: whether the frame can be seen. The UI keeps an opened app warm, hidden, while the person is
 * elsewhere; the host's visibility relay (`apps/server/src/apps/visibility-relay.ts`) turns this into
 * `document.hidden` and `visibilitychange` for the app, and holds its animation frames while hidden.
 */
export interface Visibility {
  type: "tp:visibility";
  visible: boolean;
}

/**
 * Iframe to parent: the frame loaded an address whose build is gone (the app was updated or rebuilt since it was
 * opened). Posted by the server's stale page (`apps/server/src/apps/stale-page.ts`) in place of the app; the host
 * opens the app again on its current build.
 */
export interface StaleBuild {
  type: "tp:stale-build";
}

/**
 * Iframe to parent: the person is typing in the app's page, at most once a second while they do. Sent by the host's
 * key script (`apps/server/src/apps/key-relay.ts`) with no key in it, so the host can hold back a reload until they
 * pause.
 */
export interface Typing {
  type: "tp:typing";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function isHello(v: unknown): v is Hello {
  return isObject(v) && v.type === "tp:hello" && typeof v.version === "number";
}

export function isInit(v: unknown): v is Init {
  return isObject(v) && v.type === "tp:init" && typeof v.version === "number" && isObject(v.context);
}

export function isEdgeGesture(v: unknown): v is EdgeGesture {
  return (
    isObject(v) &&
    v.type === "tp:gesture" &&
    (v.phase === "start" || v.phase === "move" || v.phase === "end" || v.phase === "cancel") &&
    typeof v.x === "number" &&
    Number.isFinite(v.x) &&
    typeof v.y === "number" &&
    Number.isFinite(v.y)
  );
}

export function isRelayedWheel(v: unknown): v is RelayedWheel {
  return (
    isObject(v) &&
    v.type === "tp:wheel" &&
    typeof v.deltaX === "number" &&
    Number.isFinite(v.deltaX) &&
    typeof v.deltaY === "number" &&
    Number.isFinite(v.deltaY) &&
    typeof v.appScrolls === "boolean"
  );
}

export function isRelayedKey(v: unknown): v is RelayedKey {
  return (
    isObject(v) &&
    v.type === "tp:shortcut" &&
    typeof v.key === "string" &&
    v.key.length > 0 &&
    v.key.length <= 32 &&
    typeof v.code === "string" &&
    v.code.length <= 32 &&
    typeof v.metaKey === "boolean" &&
    typeof v.ctrlKey === "boolean" &&
    typeof v.altKey === "boolean" &&
    typeof v.shiftKey === "boolean" &&
    (v.metaKey || v.ctrlKey || v.altKey)
  );
}

export function isStaleBuild(v: unknown): v is StaleBuild {
  return isObject(v) && v.type === "tp:stale-build";
}

export function isTyping(v: unknown): v is Typing {
  return isObject(v) && v.type === "tp:typing";
}

/** An embedded chat's slot name: short, chosen by the SDK. */
export function isSlot(v: unknown): v is string {
  return typeof v === "string" && /^[\w-]{1,32}$/.test(v);
}

const BOX_LIMIT = 100_000;

function parseBox(v: unknown): EmbedBox | null {
  if (!isObject(v)) return null;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : Number.NaN);
  const [x, y, width, height] = [n(v.x), n(v.y), n(v.width), n(v.height)];
  if ([x, y, width, height].some(Number.isNaN) || width <= 0 || height <= 0) return null;
  const clamp = (k: number) => Math.max(-BOX_LIMIT, Math.min(k, BOX_LIMIT));
  return { x: clamp(x), y: clamp(y), width: Math.min(width, BOX_LIMIT), height: Math.min(height, BOX_LIMIT) };
}

/** Checks what arrives from an app, since the iframe's code is untrusted. Returns undefined for anything malformed. */
export function parseAppMessage(v: unknown): AppToHost | undefined {
  if (!isObject(v) || typeof v.type !== "string") return undefined;
  switch (v.type) {
    case "call":
      return typeof v.id === "number" &&
        Number.isSafeInteger(v.id) &&
        typeof v.tool === "string" &&
        v.tool.length <= 100
        ? { type: "call", id: v.id, tool: v.tool, args: v.args }
        : undefined;
    case "host":
      return typeof v.id === "number" &&
        Number.isSafeInteger(v.id) &&
        typeof v.method === "string" &&
        (HOST_METHODS as readonly string[]).includes(v.method)
        ? { type: "host", id: v.id, method: v.method as HostMethod, args: v.args }
        : undefined;
    case "subscribe":
    case "unsubscribe":
      return typeof v.topic === "string" && v.topic.length <= 100
        ? { type: v.type, topic: v.topic }
        : undefined;
    case "resize":
      return typeof v.height === "number" && Number.isFinite(v.height)
        ? { type: "resize", height: Math.max(0, Math.min(v.height, 100_000)) }
        : undefined;
    case "log":
      return typeof v.text === "string" &&
        (v.level === "log" || v.level === "info" || v.level === "warn" || v.level === "error")
        ? {
            type: "log",
            level: v.level,
            text: v.text.slice(0, 2000),
            ...(v.source === "error" ? { source: "error" as const } : {}),
          }
        : undefined;
    case "embed": {
      if (!isSlot(v.slot)) return undefined;
      const box = parseBox(v.box);
      const clip = parseBox(v.clip);
      // Both or neither: a box with nothing of it in view is drawn nowhere.
      return box && clip
        ? { type: "embed", slot: v.slot, box, clip }
        : { type: "embed", slot: v.slot, box: null, clip: null };
    }
    case "unembed":
      return isSlot(v.slot) ? { type: "unembed", slot: v.slot } : undefined;
    case "ready":
      return { type: "ready" };
    default:
      return undefined;
  }
}

/** Topics an app may subscribe to (apps.md §2). Which it receives is filtered again by the host from the app's grants. */
export const TOPIC_PATTERN =
  /^(db\.changed|storage\.changed|job\.status|usage\.changed|account\.changed|memory\.changed|skills\.changed)$/;
