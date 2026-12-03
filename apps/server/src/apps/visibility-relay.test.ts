import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { VISIBILITY_RELAY_JS } from "./visibility-relay.js";

interface Media {
  paused: boolean;
  pause(): void;
  play(): Promise<void>;
}

/** The app's page with the relay running in it: a document, frames to step, and the parent to send from. */
function page(options: { tabHidden?: boolean } = {}) {
  const windowListeners = new Map<string, ((e: unknown) => void)[]>();
  const docListeners: { type: string; fn: (e: unknown) => void; capture: boolean }[] = [];
  const attributes = new Map<string, string>();
  let tabHidden = options.tabHidden ?? false;
  class Document {
    get hidden() {
      return tabHidden;
    }
    get visibilityState() {
      return tabHidden ? "hidden" : "visible";
    }
  }
  const media: Media[] = [];
  const sheets: { rules: string }[] = [];
  const document = new Document() as Document & Record<string, unknown>;
  Object.assign(document, {
    documentElement: {
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name),
    },
    adoptedStyleSheets: [] as unknown[],
    querySelectorAll: () => media,
    addEventListener: (type: string, fn: (e: unknown) => void, capture?: boolean) =>
      docListeners.push({ type, fn, capture: capture === true }),
    dispatchEvent: (event: { type: string }) => {
      let stopped = false;
      const e = Object.assign(event, { stopImmediatePropagation: () => (stopped = true) });
      // Capture listeners first, as at the target.
      const order = [...docListeners.filter((l) => l.capture), ...docListeners.filter((l) => !l.capture)];
      for (const l of order) {
        if (stopped) break;
        if (l.type === event.type) l.fn(e);
      }
      return true;
    },
  });
  // The app's own listener, as an app would add it after the relay.
  const seen: string[] = [];
  let nextFrame = 1;
  const frames = new Map<number, (t: number) => void>();
  const parent = {};
  const context: Record<string, unknown> = {
    parent,
    Document,
    document,
    Event: class {
      isTrusted = false;
      constructor(public type: string) {}
    },
    CSSStyleSheet: class {
      rules = "";
      replaceSync(text: string) {
        this.rules = text;
        sheets.push(this);
      }
    },
    requestAnimationFrame: (cb: (t: number) => void) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    addEventListener: (type: string, fn: (e: unknown) => void) =>
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]),
  };
  context.window = context;
  runInNewContext(VISIBILITY_RELAY_JS, context);
  docListeners.push({
    type: "visibilitychange",
    fn: () => seen.push(document.visibilityState as string),
    capture: false,
  });
  const app = context as {
    requestAnimationFrame(cb: (t: number) => void): number;
    cancelAnimationFrame(id: number): void;
  };
  const tell = (visible: unknown, source: unknown = parent) => {
    for (const fn of windowListeners.get("message") ?? [])
      fn({ source, data: { type: "tp:visibility", visible } });
  };
  /** The browser draws a frame: every callback waiting for it runs once. */
  const step = () => {
    const due = [...frames.values()];
    frames.clear();
    for (const cb of due) cb(16);
  };
  const switchTab = (hidden: boolean) => {
    tabHidden = hidden;
    (document.dispatchEvent as (e: unknown) => boolean)({ type: "visibilitychange", isTrusted: true });
  };
  return { document, app, tell, step, seen, attributes, media, sheets, switchTab };
}

function playing(): Media {
  const m: Media = {
    paused: false,
    pause() {
      m.paused = true;
    },
    play() {
      m.paused = false;
      return Promise.resolve();
    },
  };
  return m;
}

describe("the visibility relay", () => {
  it("lets the app see the host hiding and showing its frame through the visibility API", () => {
    const p = page();
    expect(p.document.hidden).toBe(false);
    expect(p.document.visibilityState).toBe("visible");
    p.tell(false);
    expect(p.document.hidden).toBe(true);
    expect(p.document.visibilityState).toBe("hidden");
    expect(p.attributes.has("data-tp-hidden")).toBe(true);
    p.tell(true);
    expect(p.document.hidden).toBe(false);
    expect(p.attributes.has("data-tp-hidden")).toBe(false);
    expect(p.seen).toEqual(["hidden", "visible"]);
  });

  it("says nothing for a repeat or for a message that isn't the parent's", () => {
    const p = page();
    p.tell(true);
    p.tell(false, {});
    p.tell("no");
    expect(p.document.hidden).toBe(false);
    expect(p.seen).toEqual([]);
  });

  it("holds animation frames while hidden and runs them once shown", () => {
    const p = page();
    let drawn = 0;
    const loop = () => {
      drawn++;
      p.app.requestAnimationFrame(loop);
    };
    p.app.requestAnimationFrame(loop);
    p.step();
    expect(drawn).toBe(1);
    p.tell(false);
    // The frame already asked for still runs; the next one waits.
    p.step();
    p.step();
    p.step();
    expect(drawn).toBe(2);
    p.tell(true);
    p.step();
    p.step();
    expect(drawn).toBe(4);
  });

  it("cancels a frame asked for while hidden, before and after it is shown", () => {
    const p = page();
    let ran = 0;
    p.tell(false);
    const before = p.app.requestAnimationFrame(() => ran++);
    p.app.cancelAnimationFrame(before);
    const after = p.app.requestAnimationFrame(() => ran++);
    p.tell(true);
    p.app.cancelAnimationFrame(after);
    p.step();
    expect(ran).toBe(0);
  });

  it("pauses CSS animations and playing media while hidden, and resumes the media it paused", () => {
    const p = page();
    expect(p.sheets[0]?.rules).toContain("html[data-tp-hidden]");
    expect(p.sheets[0]?.rules).toContain("animation-play-state: paused");
    expect(p.document.adoptedStyleSheets).toHaveLength(1);
    const video = playing();
    const stopped = playing();
    stopped.paused = true;
    p.media.push(video, stopped);
    p.tell(false);
    expect(video.paused).toBe(true);
    p.tell(true);
    expect(video.paused).toBe(false);
    expect(stopped.paused).toBe(true);
  });

  it("is hidden while the tab is in the background too, without a second event", () => {
    const p = page();
    p.switchTab(true);
    expect(p.document.hidden).toBe(true);
    // The browser's own event is the one the app gets.
    expect(p.seen).toEqual(["hidden"]);
    p.tell(true);
    expect(p.document.hidden).toBe(true);
    p.tell(false);
    p.switchTab(false);
    expect(p.document.hidden).toBe(true);
    p.tell(true);
    expect(p.document.hidden).toBe(false);
    expect(p.seen).toEqual(["hidden", "visible"]);
  });

  it("starts hidden in a background tab", () => {
    const p = page({ tabHidden: true });
    expect(p.document.hidden).toBe(true);
    expect(p.attributes.has("data-tp-hidden")).toBe(true);
  });
});
