import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { JobEvent } from "@turnpanel/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient } from "../api/hooks";
import { MotionProvider } from "../motion";
import type { TranscriptContext } from "./TranscriptView";
import { TranscriptView } from "./TranscriptView";
import { TranscriptStore } from "./transcript";
import type { ThreadHistory } from "./useJobTranscript";
import { FIRST_ROWS, MORE_ROWS } from "./useRowWindow";

const person = { type: "person", id: "usr_sam" } as const;

/** `count` turns, each a question and its answer: two rows a turn. */
function turns(count: number, from = 1): JobEvent[] {
  const out: JobEvent[] = [];
  let seq = (from - 1) * 4;
  const ev = (kind: string, data: unknown, turnId: string) =>
    ({
      id: `evt_${++seq}`,
      jobId: "job_1",
      spaceId: "spc_1",
      seq,
      at: "2026-10-20T09:00:00.000Z",
      turnId,
      kind,
      data,
    }) as JobEvent;
  for (let n = from; n < from + count; n++) {
    const t = `t${n}`;
    out.push(ev("turn.started", { by: person, messageId: `u${n}` }, t));
    out.push(ev("message.user", { messageId: `u${n}`, text: `Question ${n}`, attachments: [] }, t));
    out.push(ev("message.assistant", { messageId: `a${n}`, text: `Answer ${n}` }, t));
    out.push(ev("turn.ended", { outcome: "done" }, t));
  }
  return out;
}

function context(store: TranscriptStore): TranscriptContext {
  return {
    store,
    harnessLabel: "pi",
    archived: false,
    actions: {
      spaceId: "spc_1",
      personId: "usr_sam",
      canAct: false,
      rewindBlocked: null,
      busyReason: null,
      edit: vi.fn(),
      retry: vi.fn(),
      remove: vi.fn(),
      fork: vi.fn(),
      rate: vi.fn(),
    },
    host: { onOutcome: async () => {}, navigate: () => {} } as never,
    surfaceHost: () => ({ onOutcome: async () => {}, navigate: () => {} }) as never,
    responder: { respond: async () => ({}), mayAnswer: () => true, personId: "usr_sam" } as never,
    requestHost: {
      personId: "usr_sam",
      mayInstall: true,
      approveApp: async () => ({}),
      dismissApp: async () => ({}),
      consent: async () => ({}),
      appHref: "/spaces/spc_1/apps",
      automationHref: (id: string) => `/spaces/spc_1/automations/${id}`,
    } as never,
  };
}

const ROW = 100;
const VIEW = 500;

/**
 * Lays rows out as jsdom can't: each `[data-row-key]` row is 100px tall, in order, inside a scrolling `main` whose
 * view is 500px.
 */
function layout(scroller: HTMLElement) {
  let top = 0;
  const rows = () => [...scroller.querySelectorAll<HTMLElement>("[data-row-key]")];
  Object.defineProperty(scroller, "scrollTop", {
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, rows().length * ROW - VIEW));
    },
    configurable: true,
  });
  Object.defineProperty(scroller, "scrollHeight", { get: () => rows().length * ROW, configurable: true });
  Object.defineProperty(scroller, "clientHeight", { get: () => VIEW, configurable: true });
  scroller.getBoundingClientRect = () => ({ top: 0, bottom: VIEW, height: VIEW }) as DOMRect;
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const at = rows().indexOf(this);
    const y = at * ROW - top;
    return { top: y, bottom: y + ROW, height: ROW, left: 0, right: 0, width: 0, x: 0, y } as DOMRect;
  });
  return { rect, rowAt: (y: number) => rows().find((r) => r.getBoundingClientRect().bottom > y) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function draw(
  events: JobEvent[],
  props: { history?: ThreadHistory; all?: boolean; reveal?: string } = {},
  director = false,
) {
  const store = new TranscriptStore();
  store.apply(events);
  const ctx = { ...context(store), mergeRuns: director };
  const client = { callTool: vi.fn() } as unknown as ApiClient;
  const queries = createQueryClient(() => {});
  const tree = (p: typeof props) => (
    <QueryClientProvider client={queries}>
      <ApiProvider client={client}>
        <MotionProvider>
          <main>
            <TranscriptView snapshot={store.getSnapshot()} ctx={ctx} {...p} />
          </main>
        </MotionProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
  const view = render(tree(props));
  return {
    store,
    rerender: (p: typeof props) => view.rerender(tree(p)),
    main: () => screen.getByRole("main"),
  };
}

const rowCount = () => document.querySelectorAll("[data-row-key]").length;

describe("a long transcript", () => {
  it("draws its latest rows first, and more as the person asks for earlier messages", async () => {
    draw(turns(100));
    expect(rowCount()).toBe(FIRST_ROWS);
    expect(screen.getByText("Answer 100")).toBeInTheDocument();
    expect(screen.queryByText("Question 1")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    expect(rowCount()).toBe(FIRST_ROWS + MORE_ROWS);
  });

  it("draws every row for find in the thread", () => {
    draw(turns(100), { all: true });
    expect(rowCount()).toBe(200);
    expect(screen.queryByRole("button", { name: "Show earlier messages" })).not.toBeInTheDocument();
  });

  it("draws the row a notification points at, however far up it is", () => {
    draw(turns(100), { reveal: "u3" });
    expect(screen.getByText("Question 3")).toBeInTheDocument();
  });

  function shortDirector(events = turns(1)) {
    let intersect = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          intersect = () => callback([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    const history: ThreadHistory = {
      older: true,
      from: 2000,
      loadingOlder: false,
      loadOlder: vi.fn(async () => {}),
      loadAll: vi.fn(async () => {}),
      loadUntil: vi.fn(async () => false),
      loadWhole: vi.fn(async () => {}),
    };
    const view = draw(events, { history }, true);
    layout(view.main());
    act(intersect);
    return { view, history };
  }

  it("looks past four silent pages for the previous Director conversation", () => {
    const { history, view } = shortDirector([]);
    const page = (from: number) => view.rerender({ history: { ...history, from } });
    for (const from of [1700, 1400, 1100, 800]) page(from);
    expect(history.loadOlder).toHaveBeenCalledTimes(5);
    view.store.apply(turns(1));
    page(500);
    expect(screen.getByText("Answer 1")).toBeInTheDocument();
    expect(history.loadOlder).toHaveBeenCalledTimes(5);
  });

  it("bounds silent history and continues in batches when asked", async () => {
    const { history, view } = shortDirector([]);
    const page = (from: number) => view.rerender({ history: { ...history, from } });
    for (let from = 1999; from >= 1984; from--) page(from);
    expect(history.loadOlder).toHaveBeenCalledTimes(16);
    await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    page(1983);
    expect(history.loadOlder).toHaveBeenCalledTimes(18);
    page(1983);
    expect(history.loadOlder).toHaveBeenCalledTimes(18);
  });

  it("fills short Director conversations across activity pages without draining history", () => {
    const { history, view } = shortDirector();
    expect(history.loadOlder).toHaveBeenCalledOnce();
    const page = (from: number) => view.rerender({ history: { ...history, from } });
    page(2000);
    expect(history.loadOlder).toHaveBeenCalledOnce();
    page(1700);
    expect(history.loadOlder).toHaveBeenCalledTimes(2);
    page(1400);
    page(1100);
    page(800);
    expect(history.loadOlder).toHaveBeenCalledTimes(4);
  });

  it("stops fetching Director pages once visible messages fill the viewport", () => {
    const { history, view } = shortDirector();
    view.store.apply(turns(3, 2));
    view.rerender({ history: { ...history, from: 700 } });
    expect(rowCount()).toBe(8);
    expect(history.loadOlder).toHaveBeenCalledOnce();
  });

  it("doesn't drain history when folded activity keeps the top visible", async () => {
    let intersect: (near: boolean) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          intersect = (near) => callback([{ isIntersecting: near }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    const history: ThreadHistory = {
      older: true,
      loadingOlder: false,
      loadOlder: vi.fn(async () => {}),
      loadAll: vi.fn(async () => {}),
      loadUntil: vi.fn(async () => false),
      loadWhole: vi.fn(async () => {}),
    };
    const { rerender } = draw(turns(1), { history });
    act(() => intersect(true));
    expect(history.loadOlder).toHaveBeenCalledOnce();
    rerender({ history: { ...history, loadingOlder: true } });
    rerender({ history: { ...history } });
    expect(history.loadOlder).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    expect(history.loadOlder).toHaveBeenCalledTimes(2);
    act(() => intersect(false));
    act(() => intersect(true));
    expect(history.loadOlder).toHaveBeenCalledTimes(3);
  });

  it("asks for the page before once every row held is drawn", async () => {
    const history: ThreadHistory = {
      older: true,
      loadingOlder: false,
      loadOlder: vi.fn(async () => {}),
      loadAll: vi.fn(async () => {}),
      loadUntil: vi.fn(async () => false),
      loadWhole: vi.fn(async () => {}),
    };
    draw(turns(5), { history });
    expect(rowCount()).toBe(10);
    await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    expect(history.loadOlder).toHaveBeenCalledTimes(1);
  });

  it("keeps the content under the person's eyes still when earlier rows are drawn above it", async () => {
    const { main } = draw(turns(100));
    const { rowAt } = layout(main());
    // Scrolled up to the row ten from the top of what is drawn.
    main().scrollTop = 10 * ROW + 30;
    main().dispatchEvent(new Event("scroll"));
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    const reading = rowAt(0);
    const before = reading?.getBoundingClientRect().top;
    await userEvent.click(screen.getByRole("button", { name: "Show earlier messages" }));
    expect(rowCount()).toBe(FIRST_ROWS + MORE_ROWS);
    expect(rowAt(0)).toBe(reading);
    expect(reading?.getBoundingClientRect().top).toBe(before);
  });

  it("keeps the content under the person's eyes still when older history arrives and regroups the first run", async () => {
    // The first turn ran two calls; the first page starts at the second, so its first run begins mid-turn.
    const at = "2026-10-20T09:00:00.000Z";
    const head = (
      [
        ["turn.started", { by: person, messageId: "u0" }],
        ["message.user", { messageId: "u0", text: "Question 0", attachments: [] }],
        ["tool.started", { callId: "c1", name: "read", title: "Read a.txt", category: "read", input: {} }],
        ["tool.ended", { callId: "c1", status: "ok" }],
        [
          "tool.started",
          { callId: "c2", name: "bash", title: "Run the tests", category: "execute", input: {} },
        ],
        ["tool.ended", { callId: "c2", status: "ok" }],
        ["message.assistant", { messageId: "a0", text: "Answer 0" }],
        ["turn.ended", { outcome: "done" }],
      ] as const
    ).map(
      ([kind, data], i) =>
        ({
          id: `evt_h${i}`,
          jobId: "job_1",
          spaceId: "spc_1",
          seq: i + 1,
          at,
          turnId: "t0",
          kind,
          data,
        }) as JobEvent,
    );
    const rest = turns(8, 3);
    const all = [...head, ...rest];
    const { store, rerender, main } = draw(all.filter((e) => e.seq >= 5));
    expect(screen.queryByText("Question 0")).not.toBeInTheDocument();
    const { rowAt } = layout(main());
    main().scrollTop = 3 * ROW;
    main().dispatchEvent(new Event("scroll"));
    await act(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    const reading = rowAt(0);
    const before = reading?.getBoundingClientRect().top;
    act(() => store.reset(all));
    rerender({});
    // The person's question and the turn's first call arrived above; what they were reading didn't move.
    expect(screen.getByText("Question 0")).toBeInTheDocument();
    expect(reading?.isConnected).toBe(true);
    expect(reading?.getBoundingClientRect().top).toBe(before);
    expect(main().scrollTop).toBe(4 * ROW);
  });
});
