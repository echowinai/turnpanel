import { describe, expect, it } from "vitest";
import { embedJob, measure } from "./embed.js";
import { type AppToHost, type JobLink, parseAppMessage } from "./protocol.js";

/** Just enough of a page for the tracker: a viewport, styles and boxes, and the listeners it adds. */
function page(viewport = { width: 800, height: 600 }) {
  const listeners = new Map<string, Set<() => void>>();
  const styles = new Map<object, Partial<CSSStyleDeclaration>>();
  const doc = { body: {}, documentElement: {}, defaultView: undefined as unknown };
  const win = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    getComputedStyle: (el: object) => ({ overflowX: "visible", overflowY: "visible", ...styles.get(el) }),
    addEventListener: (type: string, l: () => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(l);
    },
    removeEventListener: (type: string, l: () => void) => listeners.get(type)?.delete(l),
  };
  doc.defaultView = win;
  const node = (box: { x: number; y: number; width: number; height: number }, parent: unknown = doc.body) => {
    const el = {
      ownerDocument: doc,
      isConnected: true,
      parentElement: parent,
      box,
      getBoundingClientRect() {
        const b = el.box;
        return {
          left: b.x,
          top: b.y,
          right: b.x + b.width,
          bottom: b.y + b.height,
          width: b.width,
          height: b.height,
        };
      },
    };
    return el;
  };
  const fire = (type: string) => {
    for (const l of listeners.get(type) ?? []) l();
  };
  return { node, fire, styles, listeners };
}

function transport(answer: (jobId: string) => JobLink | Error) {
  const sent: AppToHost[] = [];
  const asked: unknown[] = [];
  return {
    sent,
    asked,
    send: (m: AppToHost) => sent.push(m),
    ask: async (args: { slot: string; jobId: string }) => {
      asked.push(args);
      const a = answer(args.jobId);
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

const available = (jobId: string): JobLink => ({
  jobId,
  state: "available",
  title: "Summary",
  status: "idle",
});

describe("embedding a job's chat", () => {
  it("asks the host first, then says where the element is and follows it as the page scrolls", async () => {
    const p = page();
    const el = p.node({ x: 20, y: 100, width: 360, height: 600 });
    const t = transport(available);
    const chat = embedJob(t, el as unknown as HTMLElement, "job_mine", { readOnly: true });
    expect(await chat.ready).toMatchObject({ state: "available" });
    expect(t.asked).toEqual([{ slot: chat.slot, jobId: "job_mine", readOnly: true, compact: false }]);
    // Partly below the fold: the visible part is cut at the viewport.
    expect(t.sent).toEqual([
      {
        type: "embed",
        slot: chat.slot,
        box: { x: 20, y: 100, width: 360, height: 600 },
        clip: { x: 20, y: 100, width: 360, height: 500 },
      },
    ]);
    el.box = { x: 20, y: -200, width: 360, height: 600 };
    p.fire("scroll");
    expect(t.sent.at(-1)).toMatchObject({ clip: { x: 20, y: 0, width: 360, height: 400 } });
    // Nothing moved: nothing said.
    p.fire("scroll");
    expect(t.sent).toHaveLength(2);
    // Scrolled out of view altogether.
    el.box = { x: 20, y: -900, width: 360, height: 600 };
    p.fire("scroll");
    expect(t.sent.at(-1)).toEqual({ type: "embed", slot: chat.slot, box: null, clip: null });
    chat.destroy();
    expect(t.sent.at(-1)).toEqual({ type: "unembed", slot: chat.slot });
    expect(p.listeners.get("scroll")?.size ?? 0).toBe(0);
  });

  it("clips the chat to a scrolling ancestor", () => {
    const p = page();
    const list = p.node({ x: 0, y: 50, width: 400, height: 200 });
    p.styles.set(list, { overflowY: "auto" });
    const el = p.node({ x: 10, y: 150, width: 380, height: 300 }, list);
    expect(measure(el as unknown as Element)?.clip).toEqual({ x: 10, y: 150, width: 380, height: 100 });
    p.styles.set(el, { display: "none" });
    expect(measure(el as unknown as Element)).toBeNull();
  });

  it("draws nothing for a deleted job, and passes on a refusal", async () => {
    const p = page();
    const t = transport((jobId) =>
      jobId === "job_gone"
        ? { jobId, state: "missing" }
        : Object.assign(new Error("An app can open only the jobs it started."), { code: "forbidden" }),
    );
    const gone = embedJob(
      t,
      p.node({ x: 0, y: 0, width: 300, height: 300 }) as unknown as HTMLElement,
      "job_gone",
    );
    expect(await gone.ready).toEqual({ jobId: "job_gone", state: "missing" });
    const other = embedJob(
      t,
      p.node({ x: 0, y: 0, width: 300, height: 300 }) as unknown as HTMLElement,
      "job_x",
    );
    await expect(other.ready).rejects.toMatchObject({ code: "forbidden" });
    expect(t.sent).toEqual([]);
    expect(p.listeners.get("scroll")?.size ?? 0).toBe(0);
  });

  it("changes its options in place, under the same slot", async () => {
    const p = page();
    const t = transport(available);
    const chat = embedJob(
      t,
      p.node({ x: 0, y: 0, width: 300, height: 300 }) as unknown as HTMLElement,
      "job_mine",
    );
    await chat.ready;
    await chat.update({ compact: true });
    expect(t.asked.at(-1)).toEqual({ slot: chat.slot, jobId: "job_mine", readOnly: false, compact: true });
    chat.destroy();
    chat.destroy();
    expect(t.sent.filter((m) => m.type === "unembed")).toHaveLength(1);
  });

  it("gives each chat its own slot", () => {
    const p = page();
    const t = transport(available);
    const el = () => p.node({ x: 0, y: 0, width: 10, height: 10 }) as unknown as HTMLElement;
    const a = embedJob(t, el(), "job_a");
    const b = embedJob(t, el(), "job_b");
    expect(a.slot).not.toBe(b.slot);
    a.destroy();
    b.destroy();
  });
});

describe("the embed messages", () => {
  it("accept a slot with a box and its visible part, and drop anything malformed", () => {
    const box = { x: 1, y: 2, width: 30, height: 40 };
    expect(parseAppMessage({ type: "embed", slot: "chat-1", box, clip: box })).toEqual({
      type: "embed",
      slot: "chat-1",
      box,
      clip: box,
    });
    // Out of view, or a box with no area, is drawn nowhere.
    for (const clip of [null, { ...box, width: 0 }, { ...box, x: Number.NaN }]) {
      expect(parseAppMessage({ type: "embed", slot: "chat-1", box, clip })).toEqual({
        type: "embed",
        slot: "chat-1",
        box: null,
        clip: null,
      });
    }
    expect(parseAppMessage({ type: "embed", slot: "../x", box, clip: box })).toBeUndefined();
    expect(parseAppMessage({ type: "embed", slot: "x".repeat(40), box, clip: box })).toBeUndefined();
    expect(parseAppMessage({ type: "unembed", slot: "chat-1" })).toEqual({ type: "unembed", slot: "chat-1" });
    expect(parseAppMessage({ type: "unembed" })).toBeUndefined();
    expect(parseAppMessage({ type: "host", id: 1, method: "job.embed", args: {} })).toMatchObject({
      method: "job.embed",
    });
  });
});
