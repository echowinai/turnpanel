import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { GESTURE_RELAY_JS } from "./gesture-relay.js";

/** A stand-in element: what the relay reads off the touched element and its ancestors. */
interface El {
  nodeType: 1;
  tagName: string;
  type?: string;
  parentElement: El | null;
  attrs?: Record<string, string>;
  style?: { touchAction?: string; overflowX?: string };
  scrollWidth?: number;
  clientWidth?: number;
  scrollLeft?: number;
  getAttribute(name: string): string | null;
}

function el(over: Partial<El> = {}, parent: El | null = null): El {
  const node: El = {
    nodeType: 1,
    tagName: "DIV",
    parentElement: parent,
    scrollWidth: 100,
    clientWidth: 100,
    scrollLeft: 0,
    getAttribute: (name) => node.attrs?.[name] ?? null,
    ...over,
  };
  return node;
}

/**
 * The app's page with the relay running in it: a 390px wide frame whose parent records what it is sent. With
 * `document`, the page's own html element (its scrolling element) and body are given too.
 */
function page(document?: { html: Partial<El>; body?: Partial<El> }) {
  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const posted: Record<string, unknown>[] = [];
  const parent = { postMessage: (m: (typeof posted)[number]) => posted.push(m) };
  const html = el({ tagName: "HTML", style: {}, ...document?.html });
  const body = el({ tagName: "BODY", ...document?.body }, html);
  runInNewContext(GESTURE_RELAY_JS, {
    parent,
    innerWidth: 390,
    ...(document ? { document: { documentElement: html, body, scrollingElement: html } } : {}),
    addEventListener: (type: string, fn: (e: unknown) => void) =>
      listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    getComputedStyle: (e: El) => ({ touchAction: "auto", overflowX: "visible", ...e.style }),
  });
  const fire = (type: string, event: Record<string, unknown>) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  const tell = (left: boolean, right: boolean, source: unknown = parent) =>
    fire("message", { source, data: { type: "tp:gesture-sides", left, right } });
  const relayWheels = (on: boolean, source: unknown = parent) =>
    fire("message", { source, data: { type: "tp:wheel-relay", on } });

  /** One wheel event over `target`; returns whether the page was stopped from scrolling with it. */
  const wheel = (deltaX: number, deltaY: number, options: Record<string, unknown> & { target?: El } = {}) => {
    let stopped = false;
    fire("wheel", {
      deltaX,
      deltaY,
      deltaMode: 0,
      cancelable: true,
      defaultPrevented: false,
      target: body,
      preventDefault: () => {
        stopped = true;
      },
      ...options,
    });
    return stopped;
  };

  /** One finger from `from` to `to` in steps; returns how many moves the page was stopped from panning. */
  const swipe = (
    from: [number, number],
    to: [number, number],
    options: { target?: El; appPrevented?: boolean; lift?: "touchend" | "touchcancel" } = {},
  ) => {
    let stopped = 0;
    const touch = (x: number, y: number) => [{ clientX: x, clientY: y }];
    fire("touchstart", { touches: touch(...from), target: options.target ?? body });
    for (let i = 1; i <= 5; i++) {
      const x = from[0] + ((to[0] - from[0]) * i) / 5;
      const y = from[1] + ((to[1] - from[1]) * i) / 5;
      fire("touchmove", {
        touches: touch(x, y),
        cancelable: true,
        defaultPrevented: options.appPrevented === true,
        preventDefault: () => {
          stopped++;
        },
      });
    }
    fire(options.lift ?? "touchend", { touches: [] });
    return stopped;
  };
  return { posted, tell, swipe, body, relayWheels, wheel };
}

describe("the gesture relay in an app's page", () => {
  it("relays nothing until the host says an edge has a drawer", () => {
    const p = page();
    expect(p.swipe([5, 300], [200, 305])).toBe(0);
    expect(p.posted).toEqual([]);
  });

  it("ignores a sides message from anyone but the host", () => {
    const p = page();
    p.tell(true, true, {});
    p.swipe([5, 300], [200, 305]);
    expect(p.posted).toEqual([]);
  });

  it("relays a swipe in from the left edge, and keeps the page from panning under it", () => {
    const p = page();
    p.tell(true, true);
    const stopped = p.swipe([5, 300], [200, 310]);
    expect(p.posted[0]).toEqual({ type: "tp:gesture", phase: "start", x: 5, y: 300 });
    expect(p.posted.slice(1, -1).every((m) => m.phase === "move")).toBe(true);
    expect(p.posted.at(-2)).toMatchObject({ phase: "move", x: 200, y: 310 });
    expect(p.posted.at(-1)).toMatchObject({ phase: "end" });
    expect(stopped).toBe(p.posted.length - 2);
  });

  it("relays a swipe in from the right edge", () => {
    const p = page();
    p.tell(true, true);
    p.swipe([386, 300], [150, 300]);
    expect(p.posted[0]).toMatchObject({ phase: "start", x: 386 });
    expect(p.posted.at(-1)).toMatchObject({ phase: "end" });
  });

  it("relays a sideways swipe from anywhere in the frame, as the window's own swipe works anywhere", () => {
    const p = page();
    p.tell(true, true);
    expect(p.swipe([120, 300], [330, 300])).toBeGreaterThan(0);
    expect(p.posted[0]).toEqual({ type: "tp:gesture", phase: "start", x: 120, y: 300 });
    expect(p.posted.at(-1)).toMatchObject({ phase: "end" });
    p.posted.length = 0;
    expect(p.swipe([270, 450], [60, 440])).toBeGreaterThan(0);
    expect(p.posted[0]).toEqual({ type: "tp:gesture", phase: "start", x: 270, y: 450 });
    expect(p.posted.at(-1)).toMatchObject({ phase: "end" });
  });

  it("relays only toward a drawer that is there: rightward for the left one, leftward for the right one", () => {
    const p = page();
    p.tell(false, true);
    p.swipe([5, 300], [200, 300]);
    p.swipe([150, 300], [350, 300]);
    expect(p.posted).toEqual([]);
    p.swipe([200, 300], [20, 300]);
    expect(p.posted[0]).toMatchObject({ phase: "start", x: 200 });
    p.posted.length = 0;
    p.tell(true, false);
    p.swipe([200, 300], [20, 300]);
    expect(p.posted).toEqual([]);
    p.swipe([200, 300], [380, 300]);
    expect(p.posted[0]).toMatchObject({ phase: "start", x: 200 });
  });

  it("leaves the app taps, short moves and mostly vertical swipes, so it still scrolls and clicks", () => {
    const p = page();
    p.tell(true, true);
    expect(p.swipe([200, 300], [200, 300])).toBe(0);
    expect(p.swipe([200, 300], [207, 304])).toBe(0);
    expect(p.swipe([200, 300], [240, 500])).toBe(0);
    expect(p.swipe([200, 500], [170, 100])).toBe(0);
    expect(p.posted).toEqual([]);
  });

  it("leaves the app what it handles sideways itself", () => {
    const p = page();
    p.tell(true, true);
    const slider = el({ tagName: "INPUT", type: "range" }, p.body);
    const card = el({ attrs: { draggable: "true" } }, p.body);
    const carousel = el({ style: { touchAction: "pan-y" } }, p.body);
    // A scroller with travel left toward the finger, and a slide inside it.
    const strip = el(
      { style: { overflowX: "auto" }, scrollWidth: 900, clientWidth: 390, scrollLeft: 200 },
      p.body,
    );
    const slide = el({}, strip);
    for (const target of [slider, card, carousel, slide]) {
      p.swipe([5, 300], [200, 300], { target });
      p.swipe([150, 300], [350, 300], { target });
    }
    // The same strip with travel left the other way keeps a leftward swipe from mid-frame.
    p.swipe([300, 300], [100, 300], { target: slide });
    p.swipe([5, 300], [200, 300], { appPrevented: true });
    p.swipe([200, 300], [20, 300], { appPrevented: true });
    expect(p.posted).toEqual([]);
  });

  it("still opens the drawer over a scroller that has no travel left that way, or one that pans freely", () => {
    const p = page();
    p.tell(true, true);
    const atStart = el({ style: { overflowX: "auto" }, scrollWidth: 900, clientWidth: 390 }, p.body);
    p.swipe([5, 300], [200, 300], { target: atStart });
    expect(p.posted.filter((m) => m.phase === "start")).toHaveLength(1);
    const panning = el({ style: { touchAction: "pan-x pan-y" } }, p.body);
    p.swipe([5, 300], [200, 300], { target: panning });
    expect(p.posted.filter((m) => m.phase === "start")).toHaveLength(2);
  });

  it("passes a cancelled touch on as a cancel", () => {
    const p = page();
    p.tell(true, true);
    p.swipe([5, 300], [200, 300], { lift: "touchcancel" });
    expect(p.posted.at(-1)).toMatchObject({ phase: "cancel" });
  });
});

describe("the wheel relay in an app's page", () => {
  it("relays nothing until the host says the frame is in the right column", () => {
    const p = page();
    p.relayWheels(true, {});
    expect(p.wheel(30, 0)).toBe(false);
    p.relayWheels(true);
    p.relayWheels(false);
    expect(p.wheel(30, 0)).toBe(false);
    expect(p.posted).toEqual([]);
  });

  it("relays every trackpad wheel, and keeps a sideways one the app doesn't take from scrolling or going back", () => {
    const p = page();
    p.relayWheels(true);
    expect(p.wheel(30, 2)).toBe(true);
    expect(p.wheel(1, 40)).toBe(false);
    expect(p.posted).toEqual([
      { type: "tp:wheel", deltaX: 30, deltaY: 2, appScrolls: false },
      { type: "tp:wheel", deltaX: 1, deltaY: 40, appScrolls: false },
    ]);
  });

  it("marks a wheel the app scrolls sideways with itself, and leaves it to the app", () => {
    const p = page();
    p.relayWheels(true);
    const strip = el(
      { style: { overflowX: "auto" }, scrollWidth: 900, clientWidth: 390, scrollLeft: 0 },
      p.body,
    );
    const slide = el({}, strip);
    expect(p.wheel(30, 0, { target: slide })).toBe(false);
    // At its left edge it can't scroll further left, so that way the swipe is the column's.
    expect(p.wheel(-30, 0, { target: slide })).toBe(true);
    expect(p.wheel(30, 0, { defaultPrevented: true })).toBe(false);
    expect(p.posted.map((m) => m.appScrolls)).toEqual([true, false, true]);
  });

  it("leaves the app a wheel that scrolls the page itself sideways", () => {
    const p = page({ html: { scrollWidth: 900, clientWidth: 390 } });
    p.relayWheels(true);
    expect(p.wheel(30, 0)).toBe(false);
    expect(p.posted.map((m) => m.appScrolls)).toEqual([true]);
  });

  it("gives the column a swipe over a page a little too wide whose overflow is hidden", () => {
    // The base stylesheet hides the body's sideways overflow, which the page's viewport takes on; a header pulled
    // out with negative margins then leaves the page wider than the frame, but nobody can scroll it.
    const hiddenOnBody = page({
      html: { scrollWidth: 402, clientWidth: 390 },
      body: { style: { overflowX: "hidden" } },
    });
    hiddenOnBody.relayWheels(true);
    expect(hiddenOnBody.wheel(30, 0)).toBe(true);
    const hiddenOnHtml = page({ html: { scrollWidth: 402, clientWidth: 390, style: { overflowX: "clip" } } });
    hiddenOnHtml.relayWheels(true);
    expect(hiddenOnHtml.wheel(30, 0)).toBe(true);
    expect([...hiddenOnBody.posted, ...hiddenOnHtml.posted].map((m) => m.appScrolls)).toEqual([false, false]);
  });

  it("leaves a mouse wheel's line steps, Shift's sideways scroll and pinch zoom alone", () => {
    const p = page();
    p.relayWheels(true);
    p.wheel(3, 0, { deltaMode: 1 });
    p.wheel(30, 0, { shiftKey: true });
    p.wheel(0, 5, { ctrlKey: true });
    expect(p.posted).toEqual([]);
  });
});
