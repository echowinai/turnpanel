import { describe, expect, it } from "vitest";
import {
  dotKeyTarget,
  freshWheel,
  neighbourId,
  normalizePageId,
  sidewaysScrollerTakes,
  WHEEL_GAP_MS,
  WHEEL_THRESHOLD_PX,
  type WheelInput,
  type WheelState,
  type WheelStep,
  wheelStep,
} from "./page-nav";

const ids = ["recents", "widgets", "notes"];

describe("page ids", () => {
  it("falls back to the first page for anything that is not a page", () => {
    expect(normalizePageId("widgets", ids)).toBe("widgets");
    expect(normalizePageId("gone", ids)).toBe("recents");
    expect(normalizePageId(7, ids)).toBe("recents");
    expect(normalizePageId(null, ids)).toBe("recents");
  });

  it("finds the neighbour either way and stops at the ends", () => {
    expect(neighbourId(ids, "widgets", 1)).toBe("notes");
    expect(neighbourId(ids, "widgets", -1)).toBe("recents");
    expect(neighbourId(ids, "recents", -1)).toBeNull();
    expect(neighbourId(ids, "notes", 1)).toBeNull();
    expect(neighbourId(ids, "unknown", 1)).toBeNull();
  });

  it("maps the tab keys to a page and ignores the rest", () => {
    expect(dotKeyTarget(ids, "widgets", "ArrowRight")).toBe("notes");
    expect(dotKeyTarget(ids, "widgets", "ArrowLeft")).toBe("recents");
    expect(dotKeyTarget(ids, "notes", "ArrowRight")).toBe("notes");
    expect(dotKeyTarget(ids, "widgets", "Home")).toBe("recents");
    expect(dotKeyTarget(ids, "widgets", "End")).toBe("notes");
    expect(dotKeyTarget(ids, "widgets", "a")).toBeNull();
  });
});

type Event = [deltaX: number, deltaY: number];

/** Feed a gesture's events 16ms apart from `start`; returns every step and the state it ends in. */
function gesture(
  events: Event[],
  options: Partial<Pick<WheelInput, "canTurn" | "contentCanScroll">> & {
    state?: WheelState;
    start?: number;
  } = {},
) {
  let state = options.state ?? freshWheel;
  let now = options.start ?? 1000;
  const steps: WheelStep[] = [];
  for (const [deltaX, deltaY] of events) {
    const step = wheelStep(state, {
      deltaX,
      deltaY,
      now,
      canTurn: options.canTurn ?? (() => true),
      contentCanScroll: options.contentCanScroll ?? (() => false),
    });
    steps.push(step);
    state = step.state;
    now += 16;
  }
  const turns = steps.map((s) => s.direction).filter((d) => d !== 0);
  return { steps, state, turns, end: now };
}

const repeat = (event: Event, n: number): Event[] => Array.from({ length: n }, () => event);
/** A swipe and its inertia: a quick rise, then a long decay, like a Mac trackpad's. */
const swipeWithInertia = (sign: 1 | -1): Event[] =>
  [4, 10, 18, 26, 30, 28, 24, 20, 17, 14, 12, 10, 8, 7, 6, 5, 4, 3, 3, 2, 2, 1, 1, 1].map((d) => [
    sign * d,
    0,
  ]);

describe("trackpad swipes", () => {
  it("turns one page once a sideways swipe has travelled far enough, the strip following until then", () => {
    const { steps, turns } = gesture(repeat([15, 1], 8));
    expect(turns).toEqual([1]);
    const before = steps.slice(
      0,
      steps.findIndex((s) => s.direction !== 0),
    );
    expect(before.every((s) => s.consume)).toBe(true);
    expect(before.at(-1)?.offset).toBeLessThan(-WHEEL_THRESHOLD_PX / 2);
    expect(before.at(-1)?.offset).toBeGreaterThan(-WHEEL_THRESHOLD_PX);
  });

  it("goes back for a swipe the other way, the strip moving with the fingers", () => {
    const { steps, turns } = gesture(repeat([-20, 0], 5));
    expect(turns).toEqual([-1]);
    expect(steps[1]?.offset).toBeGreaterThan(0);
  });

  it("turns only one page for a whole swipe, however long its inertia runs", () => {
    const { turns, steps } = gesture([
      ...swipeWithInertia(1),
      ...repeat([1, 0], 20),
      [2, 0],
      [1, 0],
      [3, 0],
      [1, 0],
    ]);
    expect(turns).toEqual([1]);
    // The inertia is swallowed, so it can't scroll the page or send the browser back either.
    expect(steps.slice(-10).every((s) => s.consume && s.offset === 0)).toBe(true);
  });

  it("turns again on the next swipe once the last one has stopped", () => {
    const first = gesture(swipeWithInertia(1));
    const second = gesture(swipeWithInertia(1), { state: first.state, start: first.end + WHEEL_GAP_MS + 1 });
    expect(second.turns).toEqual([1]);
  });

  it("takes another swipe the same way during the last one's inertia as a new gesture", () => {
    const { turns } = gesture([...swipeWithInertia(1).slice(0, 14), ...swipeWithInertia(1)]);
    expect(turns).toEqual([1, 1]);
  });

  it("keeps one page for fingers that speed up after the turn, or slow and pick up a little", () => {
    expect(
      gesture([4, 10, 18, 26, 30, 36, 44, 52, 40, 30, 34, 26, 12, 4, 2, 1].map((d) => [d, 0])).turns,
    ).toEqual([1]);
  });

  it("takes a swipe back during the last one's inertia as a new gesture", () => {
    const first = gesture(swipeWithInertia(1).slice(0, 8));
    expect(first.turns).toEqual([1]);
    const back = gesture(repeat([-20, 0], 5), { state: first.state, start: first.end });
    expect(back.turns).toEqual([-1]);
  });

  it("lets go of a short swipe when it stops, and starts over after a pause", () => {
    const short = gesture(repeat([10, 0], 4));
    expect(short.turns).toEqual([]);
    const later = gesture(repeat([10, 0], 4), { state: short.state, start: short.end + WHEEL_GAP_MS + 1 });
    expect(later.turns).toEqual([]);
    expect(later.steps.at(-1)?.offset).toBe(-40);
  });

  it("leaves vertical scrolling alone, even when it drifts sideways later", () => {
    const { steps, turns } = gesture([...repeat([1, 20], 4), ...repeat([30, 2], 5)]);
    expect(turns).toEqual([]);
    expect(steps.every((s) => !s.consume && s.offset === 0)).toBe(true);
  });

  it("only takes a clearly sideways gesture", () => {
    expect(gesture(repeat([12, 10], 10)).turns).toEqual([]);
    expect(gesture(repeat([20, 4], 10)).turns).toEqual([1]);
  });

  it("leaves a small nudge alone", () => {
    const { steps, turns } = gesture([
      [3, 0],
      [2, 0],
    ]);
    expect(turns).toEqual([]);
    expect(steps.every((s) => !s.consume)).toBe(true);
  });

  it("leaves a gesture to content that can still scroll that way, for the whole gesture", () => {
    const { steps, turns } = gesture(repeat([20, 0], 10), { contentCanScroll: () => true });
    expect(turns).toEqual([]);
    expect(steps.every((s) => !s.consume)).toBe(true);
    // The content reached its edge mid-gesture: still not a page turn until the next gesture.
    let scrolls = true;
    const mid = gesture(repeat([20, 0], 10), {
      contentCanScroll: () => {
        const was = scrolls;
        scrolls = false;
        return was;
      },
    });
    expect(mid.turns).toEqual([]);
  });

  it("asks the content about the way the gesture goes", () => {
    const asked: number[] = [];
    gesture(repeat([-20, 0], 5), {
      contentCanScroll: (d) => {
        asked.push(d);
        return false;
      },
    });
    expect(asked).toEqual([-1]);
  });

  it("stops at the first and last pages without moving, and no wrap-around", () => {
    for (const canTurn of [(d: number) => d === -1, (d: number) => d === 1]) {
      const way = canTurn(1) ? -20 : 20;
      const { steps, turns } = gesture(repeat([way, 0], 20), { canTurn });
      expect(turns).toEqual([]);
      expect(steps.every((s) => s.consume && s.offset === 0)).toBe(true);
    }
  });
});

describe("sideways scrollers under a wheel", () => {
  function scroller(scrollLeft: number) {
    const stop = document.createElement("div");
    const box = document.createElement("pre");
    box.style.overflowX = "auto";
    Object.defineProperty(box, "scrollWidth", { value: 600 });
    Object.defineProperty(box, "clientWidth", { value: 200 });
    box.scrollLeft = scrollLeft;
    const inner = document.createElement("span");
    box.append(inner);
    stop.append(box);
    document.body.append(stop);
    return { stop, inner };
  }

  it("takes the wheel while it has travel left that way, and passes it on at its edge", () => {
    const start = scroller(0);
    expect(sidewaysScrollerTakes(start.inner, start.stop, 1)).toBe(true);
    expect(sidewaysScrollerTakes(start.inner, start.stop, -1)).toBe(false);
    const end = scroller(400);
    expect(sidewaysScrollerTakes(end.inner, end.stop, 1)).toBe(false);
    expect(sidewaysScrollerTakes(end.inner, end.stop, -1)).toBe(true);
  });

  it("ignores a vertical list that is only a few px wider than its box", () => {
    const stop = document.createElement("div");
    const list = document.createElement("ul");
    list.style.overflowY = "auto";
    list.style.overflowX = "auto";
    Object.defineProperty(list, "scrollWidth", { value: 206 });
    Object.defineProperty(list, "clientWidth", { value: 200 });
    const row = document.createElement("li");
    list.append(row);
    stop.append(list);
    document.body.append(stop);
    expect(sidewaysScrollerTakes(row, stop, 1)).toBe(false);
  });

  it("ignores what does not scroll sideways", () => {
    const stop = document.createElement("div");
    const plain = document.createElement("p");
    stop.append(plain);
    expect(sidewaysScrollerTakes(plain, stop, 1)).toBe(false);
  });
});
