import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../api/client";
import { ApiProvider, createQueryClient, StreamProvider } from "../api/hooks";
import type { StreamClient, StreamStatus } from "../api/stream";
import { shortcutFor } from "../shell/shortcuts";
import { useSpaceMenu } from "../sidebar/useSpaceMenu";
import { makeSpace, marketing, superSpace } from "../testing/fixtures";
import { renderPage, type ToolHandler } from "../testing/harness";
import { macShellEditing, terminalAction } from "./keys";
import { QuickTerminal } from "./QuickTerminal";
import { TerminalPage } from "./TerminalPage";
import { drawerControl, resetTerminals } from "./tabs";

// xterm needs a canvas and real layout; this stands in for the parts the terminal uses.
const xterm = vi.hoisted(() => {
  class FakeTerminal {
    static all: FakeTerminal[] = [];
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    unicode = { activeVersion: "6" };
    written: string[] = [];
    resets = 0;
    clears = 0;
    disposed = false;
    selection = "";
    keyHandler: ((e: KeyboardEvent) => boolean) | undefined;
    dataCb: ((d: string) => void) | undefined;
    resizeCb: ((s: { cols: number; rows: number }) => void) | undefined;
    titleCb: ((t: string) => void) | undefined;
    bellCb: (() => void) | undefined;
    parser = { registerOscHandler: () => ({ dispose() {} }) };
    constructor(opts: Record<string, unknown>) {
      this.options = { ...opts };
      FakeTerminal.all.push(this);
    }
    loadAddon() {}
    open(el: HTMLElement) {
      el.append(document.createElement("textarea"));
    }
    focus() {}
    buffer: { active: { type: string; baseY: number; cursorY: number; getLine: (y: number) => unknown } } = {
      active: {
        type: "normal",
        baseY: 0,
        cursorY: 0,
        getLine: () => ({ translateToString: () => this.promptLine }),
      },
    };
    modes = { mouseTrackingMode: "none" };
    /** The line the cursor is on, which the echo checks for a password prompt. */
    promptLine = "sam@box:~$ ";
    write(d: Uint8Array | string, cb?: () => void) {
      this.written.push(typeof d === "string" ? d : new TextDecoder().decode(d));
      cb?.();
    }
    reset() {
      this.resets++;
      this.written = [];
    }
    clear() {
      this.clears++;
    }
    hasSelection() {
      return this.selection.length > 0;
    }
    getSelection() {
      return this.selection;
    }
    selectAll() {}
    refresh() {}
    paste(text: string) {
      this.dataCb?.(text);
    }
    attachCustomKeyEventHandler(h: (e: KeyboardEvent) => boolean) {
      this.keyHandler = h;
    }
    onData(cb: (d: string) => void) {
      this.dataCb = cb;
      return { dispose() {} };
    }
    onResize(cb: (s: { cols: number; rows: number }) => void) {
      this.resizeCb = cb;
      return { dispose() {} };
    }
    onTitleChange(cb: (t: string) => void) {
      this.titleCb = cb;
      return { dispose() {} };
    }
    onBell(cb: () => void) {
      this.bellCb = cb;
      return { dispose() {} };
    }
    onSelectionChange() {
      return { dispose() {} };
    }
    dispose() {
      this.disposed = true;
    }
    text() {
      return this.written.join("");
    }
  }
  return { FakeTerminal };
});
vi.mock("@xterm/xterm", () => ({ Terminal: xterm.FakeTerminal }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    findNext() {
      return true;
    }
    findPrevious() {
      return true;
    }
    clearDecorations() {}
  },
}));
vi.mock("@xterm/addon-serialize", () => ({
  // The snapshot is the screen as the fake terminal holds it.
  SerializeAddon: class {
    serialize() {
      return xterm.FakeTerminal.all.at(-1)?.text() ?? "";
    }
  },
}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class {} }));

const terms = () => xterm.FakeTerminal.all.filter((t) => !t.disposed);

/** A stream with one channel per topic, whose status the test drives. */
function fakeStream() {
  const sent: { topic: string; input: unknown }[] = [];
  const channels = new Map<string, (e: unknown) => void>();
  const opened: string[] = [];
  const statusListeners = new Set<(s: StreamStatus) => void>();
  let status: StreamStatus = "open";
  const client = {
    open: (topic: string, h: { onEvent: (e: unknown) => void }) => {
      opened.push(topic);
      channels.set(topic, h.onEvent);
      return {
        id: topic,
        input: (input: unknown) => sent.push({ topic, input }),
        sendBinary() {},
        close: () => channels.delete(topic),
      };
    },
    subscribe: () => () => undefined,
    close() {},
    currentStatus: () => status,
    onStatusChange: (l: (s: StreamStatus) => void) => {
      statusListeners.add(l);
      return () => statusListeners.delete(l);
    },
  } as unknown as StreamClient;
  return {
    client,
    sent,
    opened,
    emit: (topic: string, e: unknown) => act(() => channels.get(topic)?.(e)),
    setStatus: (s: StreamStatus) =>
      act(() => {
        status = s;
        for (const l of statusListeners) l(s);
      }),
  };
}

/** The server side of terminal.open, list and close. */
function fakeServer() {
  let n = 0;
  const live = new Map<string, boolean>();
  const calls: [string, unknown][] = [];
  const tools: Record<string, ToolHandler> = {
    "terminal.open": (input) => {
      calls.push(["open", input]);
      const id = `term_${++n}`;
      live.set(id, true);
      return { terminalId: id, topic: `terminal:spc_marketing:${id}` };
    },
    "terminal.close": (input) => {
      calls.push(["close", input]);
      live.delete((input as { terminalId: string }).terminalId);
      return { ok: true };
    },
    "terminal.list": () => ({
      items: [...live].map(([id, running]) => ({
        terminalId: id,
        topic: `terminal:spc_marketing:${id}`,
        cwd: "/home/sam",
        openedAt: "2026-10-26T09:00:00.000Z",
        running,
      })),
    }),
  };
  return { tools, calls, live };
}

function renderTerminal(
  opts: { stream?: ReturnType<typeof fakeStream>; server?: ReturnType<typeof fakeServer> } = {},
) {
  const stream = opts.stream ?? fakeStream();
  const server = opts.server ?? fakeServer();
  const page = renderPage(
    <StreamProvider client={stream.client}>
      <TerminalPage />
    </StreamProvider>,
    { tools: server.tools, route: "/spaces/:spaceId/terminal", path: "/spaces/spc_marketing/terminal" },
  );
  return { stream, server, page };
}

const tabNames = () => screen.getAllByRole("tab").map((t) => t.textContent);

beforeEach(() => {
  xterm.FakeTerminal.all = [];
  window.sessionStorage.clear();
  window.localStorage.removeItem("turnpanel.ui.terminalDrawerHeight");
  Object.defineProperty(navigator, "platform", { value: "Linux x86_64", configurable: true });
});
afterEach(() => {
  resetTerminals();
  drawerControl.reset();
});

describe("the Terminal page", () => {
  async function renderHandoff() {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    const topic = stream.opened[0] as string;
    const session = {
      terminalId: "term_1",
      topic,
      jobId: "job_demo",
      running: true,
      cwd: "/work/demo",
      openedAt: "2026-01-01T00:00:00Z",
      controller: "sam",
      waiting: "Sign in",
    };
    stream.emit(topic, { type: "replay", data: btoa("ready") });
    stream.emit(topic, { type: "state", session, writable: true });
    const panel = screen.getByRole("tabpanel");
    return { stream, topic, session, panel };
  }

  it("discards a menu clipboard read that resolves after control returns", async () => {
    userEvent.setup();
    const { stream, topic, session, panel } = await renderHandoff();
    const pending = Promise.withResolvers<string>();
    const read = vi.spyOn(navigator.clipboard, "readText").mockReturnValueOnce(pending.promise);
    try {
      const before = stream.sent.length;
      fireEvent.contextMenu(panel);
      await userEvent.click(await screen.findByText("Paste"));
      expect(read).toHaveBeenCalledOnce();
      stream.emit(topic, { type: "state", session: { ...session, controller: null }, writable: true });
      await act(async () => pending.resolve("fictional clipboard text"));
      expect(stream.sent).toHaveLength(before);
    } finally {
      read.mockRestore();
    }
  });

  it("sends one private handoff line only on request and leaves Enter separate", async () => {
    const { stream, topic, session, panel } = await renderHandoff();
    const before = stream.sent.length;
    const line = `fictional.${"Abc_def-123.".repeat(180)}`;
    const open = async () => {
      fireEvent.contextMenu(panel);
      await userEvent.click(await screen.findByText("Paste privately"));
      const input = (await screen.findByLabelText("Private text")) as HTMLInputElement;
      expect(input).toHaveFocus();
      expect(input.value).toBe("");
      fireEvent.input(input, { target: { value: line } });
      return input;
    };
    const field = await open();
    const focus = vi.spyOn(terms()[0] as InstanceType<typeof xterm.FakeTerminal>, "focus");
    fireEvent.keyDown(field, { key: "Enter" });
    expect(stream.sent).toHaveLength(before);
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(field.value).toBe("");
    await waitFor(() => expect(focus).toHaveBeenCalled());
    focus.mockRestore();
    act(() => terms()[0]?.dataCb?.("\r"));
    expect(stream.sent.slice(before).map((m) => m.input)).toEqual([{ data: line }, { data: "\r" }]);
    const cancelled = await open();
    expect(fireEvent.paste(cancelled, { clipboardData: { getData: () => "first\nsecond" } })).toBe(false);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.input(cancelled, { target: { value: line.repeat(8) } });
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancelled.value).toBe("");
    const discarded = await open();
    stream.emit(topic, { type: "state", session: { ...session, controller: null }, writable: true });
    expect(discarded.value).toBe("");
    expect(screen.queryByLabelText("Private text")).toBeNull();
    expect(stream.sent).toHaveLength(before + 2);
    stream.emit(topic, { type: "state", session, writable: false });
    fireEvent.contextMenu(panel);
    expect(await screen.findByText("Paste")).toBeInTheDocument();
    expect(screen.queryByText("Paste privately")).toBeNull();
  });

  it("opens a first tab, sends typing and resizes, and writes the shell's output", async () => {
    const { stream, server } = renderTerminal();
    await waitFor(() => expect(stream.opened).toEqual(["terminal:spc_marketing:term_1"]));
    expect(server.calls[0]).toEqual(["open", { cols: 80, rows: 24 }]);
    expect(tabNames()).toEqual(["bash"]);
    const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;

    stream.emit("terminal:spc_marketing:term_1", { type: "replay", data: "" });
    stream.emit("terminal:spc_marketing:term_1", { type: "output", data: btoa("\x1b[32mhello\x1b[0m\r\n") });
    expect(term.text()).toContain("hello");

    term.dataCb?.("ls --color\r");
    term.resizeCb?.({ cols: 132, rows: 40 });
    expect(stream.sent.map((s) => s.input)).toEqual([
      { resize: { cols: 80, rows: 24 } },
      { data: "ls --color\r" },
      { resize: { cols: 132, rows: 40 } },
    ]);
  });

  it("names a tab from the shell's title, opens, switches and closes tabs, asking before closing a running one", async () => {
    const { stream, server } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    act(() => terms()[0]?.titleCb?.("sam@marketing: ~/site"));
    expect(tabNames()).toEqual(["sam@marketing: ~/site"]);

    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));
    await waitFor(() => expect(stream.opened).toHaveLength(2));
    expect(screen.getAllByRole("tab")[1]).toHaveAttribute("aria-selected", "true");

    await userEvent.click(screen.getAllByRole("tab")[0] as HTMLElement);
    expect(screen.getAllByRole("tab")[0]).toHaveAttribute("aria-selected", "true");

    await userEvent.click(screen.getByRole("button", { name: "Close sam@marketing: ~/site" }));
    const dialog = await screen.findByRole("dialog", { name: "Close this terminal?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Close terminal" }));
    await waitFor(() => expect(server.calls).toContainEqual(["close", { terminalId: "term_1" }]));
    expect(tabNames()).toEqual(["bash"]);
    expect(screen.getAllByRole("tab")[0]).toHaveAttribute("aria-selected", "true");
  });

  it("closes an ended tab without asking", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    stream.emit("terminal:spc_marketing:term_1", { type: "exit", code: 0, signal: null });
    await userEvent.click(screen.getByRole("button", { name: "Close bash" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText("No terminals open")).toBeInTheDocument();
  });

  it("says when the shell exits, and Enter starts a new one in the same tab", async () => {
    const { stream, server } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;
    stream.emit("terminal:spc_marketing:term_1", { type: "exit", code: 130, signal: null });
    expect(term.text()).toContain("[Process exited with code 130]");
    expect(term.text()).toContain("Press Enter to restart");
    expect(screen.getByRole("img", { name: "Ended" })).toBeInTheDocument();

    term.dataCb?.("x");
    expect(server.calls.filter(([n]) => n === "open")).toHaveLength(1);
    await act(async () => term.dataCb?.("\r"));
    await waitFor(() => expect(stream.opened).toContain("terminal:spc_marketing:term_2"));
    expect(term.resets).toBeGreaterThan(0);
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(
      JSON.parse(window.sessionStorage.getItem("turnpanel.terminal.tabs.spc_marketing") ?? "{}").tabs,
    ).toEqual([{ terminalId: "term_2", name: null }]);
  });

  it("re-attaches after a reload to the terminals the server still runs, and drops the rest", async () => {
    const server = fakeServer();
    server.live.set("term_7", true);
    window.sessionStorage.setItem(
      "turnpanel.terminal.tabs.spc_marketing",
      JSON.stringify({
        tabs: [
          { terminalId: "term_gone", name: null },
          { terminalId: "term_7", name: "deploy" },
        ],
        active: "term_7",
      }),
    );
    const { stream } = renderTerminal({ server });
    await waitFor(() => expect(stream.opened).toEqual(["terminal:spc_marketing:term_7"]));
    expect(tabNames()).toEqual(["deploy"]);
    expect(server.calls.filter(([n]) => n === "open")).toHaveLength(0);
    stream.emit("terminal:spc_marketing:term_7", { type: "replay", data: btoa("$ make deploy\r\n") });
    expect(terms()[0]?.text()).toContain("make deploy");
    expect(
      JSON.parse(window.sessionStorage.getItem("turnpanel.terminal.tabs.spc_marketing") ?? "{}").tabs,
    ).toEqual([{ terminalId: "term_7", name: "deploy" }]);
  });

  it("re-subscribes after the stream drops and redraws from the replay", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;
    stream.emit("terminal:spc_marketing:term_1", { type: "replay", data: "" });
    stream.emit("terminal:spc_marketing:term_1", { type: "output", data: btoa("one\r\n") });
    stream.setStatus("reconnecting");
    stream.setStatus("open");
    stream.emit("terminal:spc_marketing:term_1", { type: "replay", data: btoa("one\r\ntwo\r\n") });
    expect(term.resets).toBe(2);
    expect(term.text()).toBe("one\r\ntwo\r\n");
    expect(stream.sent.at(-1)?.input).toEqual({ resize: { cols: 80, rows: 24 } });
  });

  it("renames a tab by double-click", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    await userEvent.dblClick(screen.getByRole("tab"));
    const field = screen.getByRole("textbox", { name: "Terminal name" });
    await userEvent.clear(field);
    await userEvent.type(field, "logs{Enter}");
    expect(tabNames()).toEqual(["logs"]);
  });

  it("reorders tabs by drag", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));
    await waitFor(() => expect(stream.opened).toHaveLength(2));
    act(() => terms()[0]?.titleCb?.("first"));
    act(() => terms()[1]?.titleCb?.("second"));
    const [first, second] = screen.getAllByRole("tab") as [HTMLElement, HTMLElement];
    const dataTransfer = { setData() {}, effectAllowed: "" };
    fireEvent.dragStart(second, { dataTransfer });
    fireEvent.dragOver(first.parentElement as HTMLElement, { dataTransfer });
    fireEvent.drop(first.parentElement as HTMLElement, { dataTransfer });
    expect(tabNames()).toEqual(["second", "first"]);
  });

  it("takes the terminal's own keys: new, switch, pick by number, close", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    const surface = document.querySelector("[data-terminal-surface]") as HTMLElement;
    fireEvent.keyDown(surface, { key: "T", code: "KeyT", ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(stream.opened).toHaveLength(2));
    expect(screen.getAllByRole("tab")[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(surface, { key: "Tab", code: "Tab", ctrlKey: true });
    expect(screen.getAllByRole("tab")[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(surface, { key: "2", code: "Digit2", ctrlKey: true });
    expect(screen.getAllByRole("tab")[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(surface, { key: "W", code: "KeyW", ctrlKey: true, shiftKey: true });
    expect(await screen.findByRole("dialog", { name: "Close this terminal?" })).toBeInTheDocument();
  });

  it("leaves Ctrl+C to the shell and lets paste and Ctrl+` past xterm", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    const handler = terms()[0]?.keyHandler as (e: KeyboardEvent) => boolean;
    const key = (init: KeyboardEventInit) => handler(new KeyboardEvent("keydown", init));
    expect(key({ key: "c", code: "KeyC", ctrlKey: true })).toBe(true);
    expect(key({ key: "v", code: "KeyV", ctrlKey: true })).toBe(false);
    expect(key({ key: "`", code: "Backquote", ctrlKey: true })).toBe(false);
    expect(key({ key: "T", code: "KeyT", ctrlKey: true, shiftKey: true })).toBe(false);
  });

  it.each([
    ["Linux x86_64", { ctrlKey: true }],
    ["Linux x86_64", { ctrlKey: true, shiftKey: true }],
    ["MacIntel", { metaKey: true }],
  ] as const)("pastes on %s when the host sends no native paste event", async (platform, modifiers) => {
    Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
    userEvent.setup();
    await navigator.clipboard.writeText("fictional clipboard text");
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    terms()[0]?.keyHandler?.(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ...modifiers }));
    await waitFor(() =>
      expect(stream.sent.map((message) => message.input)).toContainEqual({
        data: "fictional clipboard text",
      }),
    );
  });

  it("cancels a pending clipboard read when a native paste arrives", async () => {
    userEvent.setup();
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    let finishRead: (text: string) => void = () => {};
    const readText = vi.spyOn(navigator.clipboard, "readText").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
        }),
    );
    const term = terms()[0];
    try {
      term?.keyHandler?.(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true }));
      await waitFor(() => expect(readText).toHaveBeenCalledOnce());
      const textarea = screen.getByRole("tabpanel").querySelector("textarea") as HTMLTextAreaElement;
      const messagesBeforePaste = stream.sent.length;
      expect(
        fireEvent.paste(textarea, { clipboardData: { getData: () => "fictional clipboard text" } }),
      ).toBe(false);
      // The real xterm handles the native event itself and emits the pasted text through onData.
      act(() => term?.paste("fictional clipboard text"));
      await act(async () => finishRead("fictional clipboard text"));
      expect(stream.sent.slice(messagesBeforePaste).map((message) => message.input)).toEqual([
        { data: "fictional clipboard text" },
      ]);
    } finally {
      readText.mockRestore();
    }
  });

  it("sends the phone keys, with a latched Ctrl", async () => {
    const { stream } = renderTerminal();
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    await userEvent.click(screen.getByRole("button", { name: "Escape" }));
    await userEvent.click(screen.getByRole("button", { name: "Up" }));
    await userEvent.click(screen.getByRole("button", { name: "Ctrl" }));
    expect(screen.getByRole("button", { name: "Ctrl" })).toHaveAttribute("aria-pressed", "true");
    act(() => terms()[0]?.dataCb?.("c"));
    expect(stream.sent.map((s) => s.input).slice(-3)).toEqual([
      { data: "\x1b" },
      { data: "\x1b[A" },
      { data: "\x03" },
    ]);
    expect(screen.getByRole("button", { name: "Ctrl" })).toHaveAttribute("aria-pressed", "false");
  });

  it("says the Computer space has no terminal, with no tabs", async () => {
    renderPage(
      <StreamProvider client={fakeStream().client}>
        <TerminalPage />
      </StreamProvider>,
      { space: superSpace, tools: fakeServer().tools },
    );
    expect(await screen.findByText(/Terminals run in a space's sandbox VM/)).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });

  it("gives a viewer no terminal", async () => {
    const server = fakeServer();
    renderPage(
      <StreamProvider client={fakeStream().client}>
        <TerminalPage />
      </StreamProvider>,
      {
        space: makeSpace({ id: "spc_marketing", name: "Marketing", role: "viewer" }),
        me: { id: "usr_viewer", role: "member" },
        tools: server.tools,
      },
    );
    expect(await screen.findByText("Terminals are for members")).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(server.calls).toEqual([]);
  });
});

describe("the quick terminal", () => {
  it("slides up with Ctrl+`, shares the tabs, resizes from its top edge and remembers the height", async () => {
    expect(
      shortcutFor(
        { key: "`", code: "Backquote", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        true,
        true,
      ),
    ).toBe("toggleTerminal");
    const stream = fakeStream();
    renderPage(
      <StreamProvider client={stream.client}>
        <QuickTerminal space={marketing} />
      </StreamProvider>,
      {
        tools: fakeServer().tools,
        route: "/spaces/:spaceId/jobs/:jobId",
        path: "/spaces/spc_marketing/jobs/job_1",
      },
    );
    expect(screen.queryByRole("region", { name: "Quick terminal" })).not.toBeInTheDocument();
    act(() => drawerControl.toggle());
    expect(await screen.findByRole("region", { name: "Quick terminal" })).toBeInTheDocument();
    await waitFor(() => expect(stream.opened).toHaveLength(1));

    const edge = screen.getByRole("separator", { name: "Resize the quick terminal" });
    fireEvent.keyDown(edge, { key: "ArrowUp" });
    expect(window.localStorage.getItem("turnpanel.ui.terminalDrawerHeight")).toBe("344");

    await userEvent.click(screen.getByRole("button", { name: "Hide the quick terminal" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Quick terminal" })).not.toBeInTheDocument(),
    );
    // Hidden, the shell keeps running.
    expect(terms()).toHaveLength(1);
    act(() => drawerControl.toggle());
    expect(await screen.findByRole("region", { name: "Quick terminal" })).toBeInTheDocument();
    expect(stream.opened).toHaveLength(1);
  });

  it("never opens for the Computer space", async () => {
    renderPage(
      <StreamProvider client={fakeStream().client}>
        <QuickTerminal space={superSpace} />
      </StreamProvider>,
      { space: superSpace, tools: fakeServer().tools },
    );
    act(() => drawerControl.show());
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Quick terminal" })).not.toBeInTheDocument(),
    );
  });
});

describe("the space's menu", () => {
  it("offers Open terminal only where the person gets one", () => {
    const { result } = renderHook(
      () =>
        useSpaceMenu({
          canAdmin: () => false,
          canTerminal: (s) => s.kind === "regular" && s.role !== "viewer",
          onRename: () => {},
        }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <ApiProvider
            client={
              {
                callTool: async () => {
                  throw new Error("offline");
                },
              } as unknown as ApiClient
            }
          >
            <QueryClientProvider client={createQueryClient(() => {})}>
              <MemoryRouter>{children}</MemoryRouter>
            </QueryClientProvider>
          </ApiProvider>
        ),
      },
    );
    const labels = (space: typeof marketing) =>
      result.current(space).flatMap((n) => (n && n.kind === "action" ? [n.label] : []));
    expect(labels(marketing)).toContain("Open terminal");
    expect(labels(superSpace)).not.toContain("Open terminal");
    expect(labels(makeSpace({ id: "spc_v", name: "Viewing", role: "viewer" }))).not.toContain(
      "Open terminal",
    );
  });
});

describe("terminal keys", () => {
  it("maps Cmd on a Mac and Ctrl elsewhere", () => {
    const k = (init: Partial<KeyboardEvent>) => ({
      key: "",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      ...init,
    });
    expect(terminalAction(k({ key: "k", code: "KeyK", metaKey: true }), true)).toEqual({ kind: "clear" });
    expect(terminalAction(k({ key: "k", code: "KeyK", ctrlKey: true }), false)).toBeNull();
    expect(terminalAction(k({ key: "3", code: "Digit3", metaKey: true }), true)).toEqual({
      kind: "select",
      index: 2,
    });
    expect(terminalAction(k({ key: "c", code: "KeyC", ctrlKey: true }), true)).toBeNull();
    expect(terminalAction(k({ key: "Tab", ctrlKey: true, shiftKey: true }), true)).toEqual({
      kind: "previous",
    });
  });
});

const topic = "terminal:spc_marketing:term_1";
const key = (init: Partial<KeyboardEvent>) =>
  ({
    type: "keydown",
    key: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    preventDefault() {},
    ...init,
  }) as KeyboardEvent;

/** A terminal that has opened its first shell and received the server's replay. */
async function readyTerminal() {
  const r = renderTerminal();
  await waitFor(() => expect(r.stream.opened).toHaveLength(1));
  const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;
  r.stream.emit(topic, { type: "replay", data: "" });
  return { ...r, term };
}
const typed = (stream: ReturnType<typeof fakeStream>) =>
  stream.sent.map((s) => s.input).filter((i) => "data" in (i as object));

describe("replay on attach", () => {
  it("drops output that arrives before the replay, since the replay already holds it", async () => {
    const { stream, term } = await readyTerminal();
    stream.emit(topic, { type: "output", data: btoa("one\r\n") });
    stream.setStatus("reconnecting");
    stream.setStatus("open");
    // The server put "two" on its screen before it cut the replay, so the replay has it: it must not be drawn twice.
    stream.emit(topic, { type: "output", data: btoa("two\r\n") });
    expect(term.text()).toBe("one\r\n");
    stream.emit(topic, { type: "replay", data: btoa("one\r\ntwo\r\n") });
    stream.emit(topic, { type: "output", data: btoa("three\r\n") });
    expect(term.text()).toBe("one\r\ntwo\r\nthree\r\n");
  });

  it("draws the output that follows a replay exactly once", async () => {
    const { stream, term } = await readyTerminal();
    stream.emit(topic, { type: "output", data: btoa("a") });
    stream.emit(topic, { type: "output", data: btoa("b") });
    expect(term.text()).toBe("ab");
  });
});

describe("the sync readout", () => {
  it("says Syncing until the replay is on screen, then Synced, and Disconnected while the stream is down", async () => {
    const r = renderTerminal();
    await waitFor(() => expect(r.stream.opened).toHaveLength(1));
    expect(await screen.findByText("Syncing")).toBeInTheDocument();
    r.stream.emit(topic, { type: "replay", data: "" });
    expect(await screen.findByText("Synced")).toBeInTheDocument();
    r.stream.setStatus("reconnecting");
    expect(await screen.findByText("Disconnected")).toBeInTheDocument();
    r.stream.setStatus("open");
    expect(await screen.findByText("Syncing")).toBeInTheDocument();
    r.stream.emit(topic, { type: "replay", data: "" });
    expect(await screen.findByText("Synced")).toBeInTheDocument();
  });

  it("is gone once the shell has ended", async () => {
    const { stream } = await readyTerminal();
    expect(await screen.findByText("Synced")).toBeInTheDocument();
    stream.emit(topic, { type: "exit", code: 0, signal: null });
    await waitFor(() => expect(screen.queryByText("Synced")).toBeNull());
  });
});

describe("reattaching after a flaky connection", () => {
  it("checks the shell at most twice however many times the stream comes back meanwhile", async () => {
    const server = fakeServer();
    let lists = 0;
    const list = server.tools["terminal.list"] as ToolHandler;
    server.tools["terminal.list"] = (input, ctx) => {
      lists++;
      return list(input, ctx);
    };
    const { stream } = renderTerminal({ server });
    await waitFor(() => expect(stream.opened).toHaveLength(1));
    stream.emit(topic, { type: "replay", data: "" });
    for (let i = 0; i < 4; i++) {
      stream.setStatus("reconnecting");
      stream.setStatus("open");
    }
    await waitFor(() => expect(lists).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 30));
    expect(lists).toBeLessThanOrEqual(2);
  });
});

describe("speculative local echo", () => {
  /** Types a character and has the shell echo it, which is how the terminal learns plain echo is safe. */
  async function learned() {
    const r = await readyTerminal();
    r.term.dataCb?.("a");
    r.stream.emit(topic, { type: "output", data: btoa("a") });
    return r;
  }

  it("shows a typed character before the shell answers, then replaces it with the real screen", async () => {
    const { stream, term } = await learned();
    const resets = term.resets;
    term.dataCb?.("b");
    expect(term.text()).toBe("ab");
    stream.emit(topic, { type: "output", data: btoa("b") });
    await waitFor(() => expect(term.resets).toBeGreaterThan(resets));
    expect(term.text()).toBe("ab");
    expect(typed(stream)).toEqual([{ data: "a" }, { data: "b" }]);
  });

  it("puts the real screen back when the shell says something else", async () => {
    const { stream, term } = await learned();
    term.dataCb?.("b");
    stream.emit(topic, { type: "output", data: btoa("\r\nbash: b: command not found") });
    await waitFor(() => expect(term.text()).toBe("a\r\nbash: b: command not found"));
  });

  it("drops a guess the shell never answers, after a moment", async () => {
    const { term } = await learned();
    vi.useFakeTimers();
    try {
      term.dataCb?.("b");
      expect(term.text()).toBe("ab");
      vi.advanceTimersByTime(1300);
      expect(term.text()).toBe("a");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never guesses at a password prompt", async () => {
    const { term } = await learned();
    term.promptLine = "[sudo] password for sam: ";
    term.dataCb?.("s");
    expect(term.text()).toBe("a");
  });

  it("never guesses in a full-screen program or one that tracks the mouse", async () => {
    const { term } = await learned();
    term.buffer.active.type = "alternate";
    term.dataCb?.("x");
    expect(term.text()).toBe("a");
    term.buffer.active.type = "normal";
    term.modes.mouseTrackingMode = "any";
    term.dataCb?.("y");
    expect(term.text()).toBe("a");
  });

  it("stops guessing after output with a control sequence it doesn't know", async () => {
    const { stream, term } = await learned();
    stream.emit(topic, { type: "output", data: btoa("\x1b[?2004h") });
    term.dataCb?.("c");
    expect(term.text()).toBe("a\x1b[?2004h");
  });

  it("does not guess before the replay has been drawn", async () => {
    const r = renderTerminal();
    await waitFor(() => expect(r.stream.opened).toHaveLength(1));
    const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;
    term.dataCb?.("a");
    expect(term.text()).toBe("");
  });
});

describe("sizes and Mac keys", () => {
  it("clamps a size the shell can't take before sending it", async () => {
    const { stream, term } = await readyTerminal();
    term.resizeCb?.({ cols: 9999, rows: 1 });
    expect(stream.sent.at(-1)?.input).toEqual({ resize: { cols: 500, rows: 2 } });
  });

  it("sends Option+Backspace as delete-word and Cmd+Left as start-of-line on a Mac", async () => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
    const { stream, term } = await readyTerminal();
    expect(term.keyHandler?.(key({ key: "Backspace", altKey: true }))).toBe(false);
    expect(term.keyHandler?.(key({ key: "ArrowLeft", metaKey: true }))).toBe(false);
    expect(typed(stream)).toEqual([{ data: "\x17" }, { data: "\x01" }]);
  });

  it("leaves Option+Backspace to xterm off a Mac", async () => {
    const { stream, term } = await readyTerminal();
    expect(term.keyHandler?.(key({ key: "Backspace", altKey: true }))).toBe(true);
    expect(typed(stream)).toEqual([]);
  });
});

describe("macShellEditing", () => {
  it("maps the Mac line-editing chords and nothing else", () => {
    expect(macShellEditing(key({ key: "Backspace", altKey: true }), true)).toBe("\x17");
    expect(macShellEditing(key({ key: "Backspace", metaKey: true }), true)).toBe("\x15");
    expect(macShellEditing(key({ key: "ArrowLeft", metaKey: true }), true)).toBe("\x01");
    expect(macShellEditing(key({ key: "ArrowRight", metaKey: true }), true)).toBe("\x05");
    expect(macShellEditing(key({ key: "ArrowLeft", metaKey: true, shiftKey: true }), true)).toBeNull();
    expect(macShellEditing(key({ key: "Backspace", altKey: true, ctrlKey: true }), true)).toBeNull();
    expect(macShellEditing(key({ key: "a", metaKey: true }), true)).toBeNull();
    expect(macShellEditing(key({ key: "Backspace", altKey: true }), false)).toBeNull();
    expect(macShellEditing(key({ type: "keyup", key: "Backspace", altKey: true }), true)).toBeNull();
  });
});

it("attaches shared observers without sending typing or resizing, and closing only detaches", async () => {
  const { SpaceTerminals } = await import("./tabs");
  const stream = fakeStream();
  const callTool = vi.fn();
  const tabs = new SpaceTerminals("spc_marketing", { callTool } as unknown as ApiClient, stream.client);
  const summary = {
    terminalId: "term_shared",
    topic: "terminal:spc_marketing:term_shared",
    jobId: "job_build",
    cwd: "/work/demo",
    openedAt: "2026-01-01T00:00:00Z",
    running: true,
    title: "npm run dev",
    cols: 80,
    rows: 24,
  };
  tabs.attach(summary);
  stream.emit(summary.topic, { type: "replay", data: btoa("ready") });
  stream.emit(summary.topic, { type: "state", session: summary, writable: false });
  const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;
  term.dataCb?.("hello");
  term.resizeCb?.({ cols: 120, rows: 40 });
  expect(stream.sent).toEqual([]);
  expect(term.text()).toContain("ready");
  stream.emit(summary.topic, { type: "state", session: summary, writable: true });
  term.dataCb?.("yes\r");
  expect(stream.sent.at(-1)?.input).toEqual({ data: "yes\r" });
  tabs.close(tabs.active?.key ?? "");
  expect(callTool).not.toHaveBeenCalled();
});

it("never restarts a job's terminal from Enter once its program has ended", async () => {
  const { SpaceTerminals } = await import("./tabs");
  const stream = fakeStream();
  const callTool = vi.fn();
  const tabs = new SpaceTerminals("spc_marketing", { callTool } as unknown as ApiClient, stream.client);
  const summary = {
    terminalId: "term_job",
    topic: "terminal:spc_marketing:term_job",
    jobId: "job_build",
    cwd: "/work/demo",
    openedAt: "2026-01-01T00:00:00Z",
    running: true,
    title: "npm run migrate",
    cols: 80,
    rows: 24,
  };
  tabs.attach(summary);
  stream.emit(summary.topic, { type: "replay", data: "" });
  stream.emit(summary.topic, { type: "state", session: summary, writable: true });
  stream.emit(summary.topic, { type: "exit", code: 0, signal: null });
  const term = terms()[0] as InstanceType<typeof xterm.FakeTerminal>;
  expect(term.text()).toContain("Use Restart to run it again");
  expect(term.text()).not.toContain("Press Enter to restart");
  await act(async () => term.dataCb?.("\r"));
  expect(callTool).not.toHaveBeenCalled();
  tabs.dispose();
});

it("attaches again when the server ends a terminal's subscription, or shows the end once it is gone", async () => {
  vi.useFakeTimers();
  try {
    const { SpaceTerminals } = await import("./tabs");
    const stream = fakeStream();
    const errors = new Map<string, () => void>();
    const open = stream.client.open.bind(stream.client);
    (stream.client as { open: unknown }).open = (
      topic: string,
      h: { onEvent: (e: unknown) => void; onError?: () => void },
    ) => {
      if (h.onError) errors.set(topic, h.onError);
      return open(topic as never, h as never);
    };
    let running = true;
    const callTool = vi.fn(async () => ({
      items: [{ terminalId: "term_job", topic: "terminal:spc_marketing:term_job", running }],
    }));
    const tabs = new SpaceTerminals("spc_marketing", { callTool } as unknown as ApiClient, stream.client);
    const topic = "terminal:spc_marketing:term_job";
    tabs.attach({
      terminalId: "term_job",
      topic,
      jobId: "job_build",
      cwd: "/work/demo",
      openedAt: "2026-01-01T00:00:00Z",
      running: true,
    });
    expect(stream.opened).toEqual([topic]);
    act(() => errors.get(topic)?.());
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(stream.opened).toEqual([topic, topic]);
    running = false;
    act(() => errors.get(topic)?.());
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(stream.opened).toHaveLength(2);
    expect(tabs.active?.status).toBe("exited");
    tabs.dispose();
  } finally {
    vi.useRealTimers();
  }
});
