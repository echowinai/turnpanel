import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { BrowserLiveState, LiveFrame } from "@turnpanel/api/browser-live";
import { encodeLiveFrame } from "@turnpanel/api/browser-live";
import { describe, expect, it, vi } from "vitest";
import { StreamProvider } from "../api/hooks";
import type { Channel, StreamClient } from "../api/stream";
import type { DecodedPicture, DecoderLike } from "./frames";
import { type Codecs, LiveView } from "./LiveView";

const state = (over: Partial<BrowserLiveState> = {}): BrowserLiveState => ({
  type: "state",
  status: "running",
  tabs: [
    {
      tabId: "t1",
      url: "https://shop.example.org/",
      title: "Garden Shop",
      active: true,
      owner: "job_a",
      device: "mobile",
    },
  ],
  watching: "t1",
  video: "h264",
  controller: null,
  handoff: null,
  canControl: true,
  ...over,
});

class FakeDecoder implements DecoderLike {
  state: DecoderLike["state"] = "unconfigured";
  decodeQueueSize = 0;
  decoded: { type: string }[] = [];
  constructor(readonly output: (p: DecodedPicture) => void) {}
  configure() {
    this.state = "configured";
  }
  decode(c: unknown) {
    this.decoded.push(c as { type: string });
    this.output({ displayWidth: 390, displayHeight: 844, close: () => undefined });
  }
  reset() {
    this.state = "unconfigured";
  }
  close() {
    this.state = "closed";
  }
}

function setup() {
  const inputs: unknown[] = [];
  /** The acknowledgements of pictures shown, kept apart: they are sent whatever the viewer may do. */
  const acks: unknown[] = [];
  let status = "open";
  const listeners = new Set<(s: string) => void>();
  let handlers: { onEvent(e: unknown): void; onBinary(d: Uint8Array, id: string): void } | undefined;
  const channel: Channel = {
    id: "s1",
    input: (i) => ((i as { type: string }).type === "ack" ? acks : inputs).push(i),
    sendBinary: () => undefined,
    close: vi.fn(),
  };
  const stream = {
    open: (_t: string, h: typeof handlers) => {
      handlers = h;
      return channel;
    },
    close: () => undefined,
    onStatusChange: (fn: (s: string) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    currentStatus: () => status,
  } as unknown as StreamClient;
  const decoders: FakeDecoder[] = [];
  const codecs: Codecs = {
    createDecoder: (output) => {
      const d = new FakeDecoder(output);
      decoders.push(d);
      return d;
    },
    chunk: (init) => init,
  };
  const ui = (meId = "usr_sam", c: Codecs | null = codecs) => (
    <StreamProvider client={stream}>
      <LiveView spaceId="spc_alpha" spaceName="Sales Desk" meId={meId} codecs={c} />
    </StreamProvider>
  );
  const view = render(ui());
  return {
    ...view,
    inputs,
    acks,
    decoders,
    channel,
    emit: (e: unknown) => act(() => handlers?.onEvent(e)),
    binary: (d: Uint8Array, id = "s1") => act(() => handlers?.onBinary(d, id)),
    rerenderAs: (id: string, c?: Codecs | null) => view.rerender(ui(id, c)),
    setStatus: (s: string) =>
      act(() => {
        status = s;
        for (const fn of listeners) fn(s);
      }),
  };
}

const frame = (over: Partial<LiveFrame> = {}): LiveFrame => ({
  seq: 1,
  keyframe: true,
  codec: "h264",
  captureTime: 1000,
  width: 390,
  height: 844,
  payload: Uint8Array.from([
    0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0, 0, 0, 1, 0x68, 0xce, 0, 0, 1, 0x65, 1,
  ]),
  ...over,
});

describe("LiveView", () => {
  it("says what is going on before there is a picture", async () => {
    const { emit } = setup();
    expect(screen.getByText("Connecting to the browser.")).toBeInTheDocument();
    await emit(state({ status: "stopped", tabs: [], watching: null }));
    expect(screen.getByText(/The browser is off/)).toBeInTheDocument();
    await emit(state({ status: "unavailable", reason: "Chromium is not installed in this space's image." }));
    expect(screen.getByText(/Chromium is not installed/)).toBeInTheDocument();
    // Computer's first start downloads the browser and says how far it has got.
    await emit(state({ status: "starting", reason: "Downloading the browser: 40%" }));
    expect(screen.getByText("The browser is starting.")).toBeInTheDocument();
    expect(screen.getByText("Downloading the browser: 40%")).toBeInTheDocument();
    await emit(state());
    expect(screen.getByText("Waiting for the first picture.")).toBeInTheDocument();
  });

  it("asks for JPEG pictures when this browser cannot decode H.264", async () => {
    const { emit, rerenderAs, inputs } = setup();
    rerenderAs("usr_sam", null);
    await emit(state());
    expect(inputs).toContainEqual({ type: "video", codec: "jpeg" });
    expect(screen.queryByText(/WebCodecs/)).not.toBeInTheDocument();
    expect(screen.getByText("Waiting for the first picture.")).toBeInTheDocument();
  });

  it("decodes frames addressed to its subscription and ignores everyone else's", async () => {
    const { emit, binary, decoders } = setup();
    await emit(state());
    await binary(encodeLiveFrame("s9", frame()), "s1");
    await binary(Uint8Array.from([1, 2, 3]), "s1");
    expect(decoders).toHaveLength(0);
    await binary(encodeLiveFrame("s1", frame()));
    expect(decoders[0]?.decoded.map((c) => c.type)).toEqual(["key"]);
  });

  it("keeps a dimmed last picture with a small reconnect indicator when the connection drops", async () => {
    const { emit, binary, setStatus } = setup();
    await emit(state());
    await binary(encodeLiveFrame("s1", frame()));
    setStatus("reconnecting");
    const canvas = screen.getByRole("img", { name: /agent browser/i });
    expect(canvas).not.toHaveClass("invisible");
    expect(canvas).toHaveClass("opacity-60");
    expect(screen.getByText("Reconnecting")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for the first picture.")).not.toBeInTheDocument();
    setStatus("open");
    await binary(encodeLiveFrame("s1", frame({ seq: 2 })));
    expect(canvas).not.toHaveClass("opacity-60");
    expect(screen.queryByText("Reconnecting")).not.toBeInTheDocument();
  });

  it("lists the tabs and switches the watched one", async () => {
    const { emit, inputs } = setup();
    await emit(
      state({
        tabs: [
          {
            tabId: "t1",
            url: "https://shop.example.org/",
            title: "Garden Shop",
            active: true,
            owner: "job_a",
            device: "mobile",
          },
          {
            tabId: "t2",
            url: "https://crm.example.org/",
            title: "",
            active: false,
            owner: "job_b",
            device: "desktop",
          },
        ],
      }),
    );
    const tab = screen.getByRole("tab", { name: "crm.example.org" });
    await userEvent.click(tab);
    expect(inputs).toContainEqual({ type: "watch", tabId: "t2" });
    expect(screen.getByRole("tab", { name: "Garden Shop" })).toHaveAttribute("aria-selected", "true");
  });

  it("takes control, then gives it back", async () => {
    const { emit, inputs, rerenderAs } = setup();
    await emit(state());
    await userEvent.click(screen.getByRole("button", { name: "Take control" }));
    expect(inputs).toContainEqual({ type: "take" });
    await emit(state({ controller: { personId: "usr_sam" } }));
    expect(screen.queryByRole("button", { name: "Take control" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Give back" }));
    expect(inputs).toContainEqual({ type: "give_back" });
    // For anyone else the browser is taken.
    rerenderAs("usr_priya");
    await emit(state({ controller: { personId: "usr_sam" } }));
    expect(screen.getByText("Someone else has control")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Give back" })).not.toBeInTheDocument();
  });

  it("offers no control to someone who may only watch", async () => {
    const { emit } = setup();
    await emit(state({ canControl: false }));
    expect(screen.queryByRole("button", { name: "Take control" })).not.toBeInTheDocument();
  });

  it("shows what a job is waiting for, names who can use the sign-in, and lets the person say the site refuses", async () => {
    const { emit, inputs } = setup();
    await emit(
      state({
        handoff: {
          jobId: "job_a",
          reason: "Sign in to Linear, then give control back",
          site: "linear.example.org",
        },
      }),
    );
    const strip = screen.getByText("Sign in to Linear, then give control back").closest("[role=status]");
    expect(strip).toHaveTextContent("Everyone in Sales Desk will be able to use a sign-in made here.");
    await emit(
      state({
        handoff: { jobId: "job_a", reason: "Sign in", site: "linear.example.org" },
        controller: { personId: "usr_sam" },
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "This site won't let me sign in" }));
    expect(inputs).toContainEqual({ type: "signin_unavailable" });
  });

  it("sends clicks, keys, wheel and paste only while the person has control, in the page's own pixels", async () => {
    const { emit, inputs, binary } = setup();
    await emit(state());
    await binary(encodeLiveFrame("s1", frame()));
    const canvas = screen.getByRole("img", { name: /agent browser/i });
    // Not in control yet: nothing goes up.
    await userEvent.click(canvas);
    expect(inputs.filter((i) => (i as { type: string }).type === "mouse")).toHaveLength(0);

    await emit(state({ controller: { personId: "usr_sam" } }));
    canvas.getBoundingClientRect = () => ({
      left: 10,
      top: 20,
      width: 195,
      height: 422,
      right: 205,
      bottom: 442,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    });
    const c = canvas as HTMLCanvasElement;
    c.width = 390;
    c.height = 844;
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 110, clientY: 120, button: 0 }),
      );
      canvas.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 110, clientY: 120, button: 0 }),
      );
    });
    const mouse = inputs.filter((i) => (i as { type: string }).type === "mouse") as {
      action: string;
      x: number;
      y: number;
    }[];
    expect(mouse.map((m) => m.action)).toEqual(["down", "up"]);
    // Half size on screen: page pixels are twice the canvas offset.
    expect(mouse[0]).toMatchObject({ x: 200, y: 200 });

    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, clientX: 110, clientY: 120, button: 0 }),
      );
      canvas.dispatchEvent(
        new PointerEvent("pointermove", { bubbles: true, clientX: 130, clientY: 120, buttons: 1 }),
      );
      canvas.dispatchEvent(
        new PointerEvent("pointerup", { bubbles: true, clientX: 130, clientY: 120, button: 0 }),
      );
    });
    const gestures = inputs.filter((i) => (i as { type: string }).type === "mouse");
    expect(gestures.slice(-3)).toEqual([
      expect.objectContaining({ action: "down", clickCount: 2 }),
      expect.objectContaining({ action: "move", button: "left" }),
      expect.objectContaining({ action: "up", clickCount: 2 }),
    ]);

    canvas.focus();
    await userEvent.keyboard("a");
    expect(inputs).toContainEqual(
      expect.objectContaining({ type: "key", action: "down", key: "a", text: "a" }),
    );
    expect(inputs).toContainEqual(expect.objectContaining({ type: "key", action: "up", key: "a" }));

    // TurnPanel's own chords reach the shell instead of the page, as from a text field; "?" is typing.
    const seen: string[] = [];
    const onKey = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener("keydown", onKey);
    inputs.length = 0;
    await userEvent.keyboard("{Control>}b{/Control}{Control>}k{/Control}");
    await userEvent.keyboard("{Alt>},{/Alt}");
    window.removeEventListener("keydown", onKey);
    expect(
      inputs.filter(
        (i) =>
          (i as { key?: string }).key &&
          (i as { key: string }).key !== "Control" &&
          (i as { key: string }).key !== "Alt",
      ),
    ).toEqual([]);
    expect(seen).toEqual(expect.arrayContaining(["b", "k", ","]));
    await userEvent.keyboard("?");
    expect(inputs).toContainEqual(expect.objectContaining({ type: "key", action: "down", key: "?" }));
  });

  it("pastes what the person pastes while the view has focus, though a canvas gets no paste event itself", async () => {
    const { emit, inputs, binary } = setup();
    await emit(state({ controller: { personId: "usr_sam" } }));
    await binary(encodeLiveFrame("s1", frame()));
    const canvas = screen.getByRole("img", { name: /agent browser/i });
    canvas.focus();
    const paste = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "order 4471" } });
    await act(async () => {
      document.dispatchEvent(paste);
    });
    expect(inputs).toContainEqual({ type: "paste", text: "order 4471" });
    expect(paste.defaultPrevented).toBe(true);
  });

  it("opens TurnPanel's own menu on right-click, with Paste from the clipboard", async () => {
    const { emit, inputs, binary } = setup();
    await emit(state({ controller: { personId: "usr_sam" } }));
    await binary(encodeLiveFrame("s1", frame()));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { readText: async () => "sam@example.org", writeText: async () => {} },
    });
    const canvas = screen.getByRole("img", { name: /agent browser/i });
    await act(async () => {
      canvas.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 2, clientX: 30, clientY: 40 }),
      );
      canvas.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 40 }),
      );
    });
    // The right button never reaches the page, whose own menu would open out of view.
    expect(inputs.filter((i) => (i as { type: string }).type === "mouse")).toHaveLength(0);
    await userEvent.click(await screen.findByRole("menuitem", { name: "Paste" }));
    await waitFor(() => expect(inputs).toContainEqual({ type: "paste", text: "sam@example.org" }));
  });

  it("goes to an address, back, forward and reload only when no one else has control", async () => {
    const { emit, inputs } = setup();
    await emit(state({ controller: { personId: "usr_priya" } }));
    const address = screen.getByRole("textbox", { name: "Address" });
    expect(address).toHaveValue("https://shop.example.org/");
    expect(address).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Reload" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reload" })).toHaveAttribute(
      "title",
      "Reload (someone else has control)",
    );
    await emit(state({ controller: { personId: "usr_sam" } }));
    await userEvent.clear(address);
    await userEvent.type(address, "crm.example.org{Enter}");
    expect(inputs).toContainEqual({ type: "navigate", url: "crm.example.org" });
    await userEvent.click(screen.getByRole("button", { name: "Forward" }));
    await userEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(inputs).toContainEqual({ type: "history", action: "forward" });
    expect(inputs).toContainEqual({ type: "history", action: "reload" });
  });

  it("says who is watching and shows Working while a job acts", async () => {
    const { emit } = setup();
    await emit(state({ viewers: 3, acting: ["job_a"] }));
    expect(screen.getByText("3 people watching")).toBeInTheDocument();
    expect(screen.getByText("No one has control")).toBeInTheDocument();
    expect(screen.getByText("The agent is working in the browser")).toBeInTheDocument();
    expect(screen.getByText("live")).toBeInTheDocument();
  });

  it("shows a refusal from the server as a notice", async () => {
    const { emit } = setup();
    await emit(state());
    await emit({ type: "notice", code: "conflict", message: "There is no later page." });
    expect(screen.getByText("There is no later page.")).toBeInTheDocument();
  });

  it("opens a tab, closes one and takes control first when nobody has it", async () => {
    const { emit, inputs } = setup();
    await emit(state());
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    // The take goes up before the action, on the same subscription.
    expect(inputs).toEqual([{ type: "take" }, { type: "new_tab" }]);
    await emit(state({ controller: { personId: "usr_sam" } }));
    inputs.length = 0;
    await userEvent.click(screen.getByRole("button", { name: "Close Garden Shop" }));
    // Already in control: no second take.
    expect(inputs).toEqual([{ type: "close_tab", tabId: "t1" }]);
  });

  it("closes a tab on a middle click, and names the person who opened one", async () => {
    const { emit, inputs } = setup();
    await emit(
      state({
        controller: { personId: "usr_sam" },
        tabs: [
          {
            tabId: "t1",
            url: "https://shop.example.org/",
            title: "Garden Shop",
            active: true,
            owner: "job_a",
            device: "mobile",
          },
          {
            tabId: "t2",
            url: "https://crm.example.org/",
            title: "",
            active: false,
            owner: "person:usr_sam",
            device: "desktop",
          },
        ],
      }),
    );
    const tab = screen.getByRole("tab", { name: "crm.example.org" });
    expect(tab).toHaveAttribute("title", "https://crm.example.org/ (Opened by you)");
    await userEvent.pointer({ keys: "[MouseMiddle]", target: tab });
    expect(inputs).toContainEqual({ type: "close_tab", tabId: "t2" });
  });

  it("keeps new tab, close and the address off while someone else has control or a job is working", async () => {
    const { emit, inputs } = setup();
    await emit(state({ controller: { personId: "usr_priya" } }));
    expect(screen.getByRole("button", { name: "New tab" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close Garden Shop" })).toBeDisabled();
    await emit(state({ acting: ["job_a"] }));
    expect(screen.getByRole("button", { name: "New tab" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
    await emit(state({ handoff: { jobId: "job_a", reason: "Sign in" } }));
    expect(screen.getByRole("button", { name: "New tab" })).toBeDisabled();
    await emit(state({ canControl: false }));
    expect(screen.getByRole("button", { name: "New tab" })).toBeDisabled();
    expect(inputs.filter((i) => (i as { type: string }).type === "take")).toEqual([]);
  });

  it("switches the device view with a take first when nobody has control", async () => {
    const { emit, inputs } = setup();
    await emit(state());
    await userEvent.click(screen.getByRole("button", { name: "Desktop browser view" }));
    expect(inputs).toEqual([{ type: "take" }, { type: "device", device: "desktop" }]);
  });

  it("draws the page's own pointer while the person has control, and the arrow while they watch", async () => {
    const { emit } = setup();
    await emit(state({ controller: { personId: "usr_sam" } }));
    await emit({ type: "cursor", cursor: "pointer" });
    const view = screen.getByRole("img", { name: /You have control/ });
    expect(view).toHaveStyle({ cursor: "pointer" });
    await emit(state());
    expect(screen.getByRole("img", { name: "The agent browser, live" })).toHaveStyle({ cursor: "default" });
  });

  it("goes to an address with a take first when nobody has control", async () => {
    const { emit, inputs } = setup();
    await emit(state());
    const address = screen.getByRole("textbox", { name: "Address" });
    await userEvent.clear(address);
    await userEvent.type(address, "crm.example.org{Enter}");
    expect(inputs).toEqual([{ type: "take" }, { type: "navigate", url: "crm.example.org" }]);
  });

  describe("with no tab open", () => {
    const none = (over: Partial<BrowserLiveState> = {}) =>
      state({ status: "stopped", tabs: [], watching: null, ...over });

    it("starts at a focused address: Enter opens a tab and goes there, with no New tab press first", async () => {
      const { emit, inputs } = setup();
      await emit(none());
      expect(screen.queryByRole("button", { name: "Open a tab" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "Address" })).toHaveFocus();
      await userEvent.keyboard("crm.example.org{Enter}");
      expect(inputs).toEqual([{ type: "take" }, { type: "new_tab", url: "crm.example.org" }]);
    });

    it("opens the tab without a take when the person already has control", async () => {
      const { emit, inputs } = setup();
      await emit(none({ status: "running", controller: { personId: "usr_sam" } }));
      await userEvent.keyboard("https://crm.example.org/deals{Enter}");
      expect(inputs).toEqual([{ type: "new_tab", url: "https://crm.example.org/deals" }]);
    });

    it("searches words that are not an address, from either box", async () => {
      const { emit, inputs } = setup();
      await emit(none());
      await userEvent.keyboard("garden shop roses{Enter}");
      expect(inputs.at(-1)).toEqual({
        type: "new_tab",
        url: "https://duckduckgo.com/?q=garden%20shop%20roses",
      });
      inputs.length = 0;
      await userEvent.type(
        screen.getByRole("textbox", { name: "Search or enter an address" }),
        "red tulips{Enter}",
      );
      expect(inputs).toEqual([
        { type: "take" },
        { type: "new_tab", url: "https://duckduckgo.com/?q=red%20tulips" },
      ]);
    });

    it("leaves the address alone while someone else has control", async () => {
      const { emit, inputs } = setup();
      await emit(none({ status: "running", controller: { personId: "usr_priya" } }));
      expect(screen.getByRole("textbox", { name: "Address" })).toHaveAttribute("readonly");
      await userEvent.type(screen.getByRole("textbox", { name: "Address" }), "x{Enter}");
      expect(inputs).toEqual([]);
    });

    it("keeps a compact plus in the tab strip for more tabs", async () => {
      const { emit, inputs } = setup();
      await emit(state({ controller: { personId: "usr_sam" } }));
      await userEvent.click(screen.getByRole("button", { name: "New tab" }));
      expect(inputs).toEqual([{ type: "new_tab" }]);
    });
  });

  it("selects the address on focus and puts the page's address back on Escape", async () => {
    const { emit } = setup();
    await emit(state());
    const address = screen.getByRole("textbox", { name: "Address" }) as HTMLInputElement;
    await userEvent.click(address);
    expect(address.selectionStart).toBe(0);
    expect(address.selectionEnd).toBe(address.value.length);
    await userEvent.keyboard("garden");
    expect(address).toHaveValue("garden");
    await userEvent.keyboard("{Escape}");
    expect(address).toHaveValue("https://shop.example.org/");
    expect(address).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(address).not.toHaveFocus();
  });

  it("hints whether the page is secure", async () => {
    const { emit } = setup();
    await emit(state());
    expect(screen.getByRole("img", { name: "Secure connection" })).toBeInTheDocument();
    await emit(
      state({
        tabs: [{ ...(state().tabs[0] as BrowserLiveState["tabs"][number]), url: "http://shop.example.org/" }],
      }),
    );
    expect(screen.getByRole("img", { name: "Not secure" })).toBeInTheDocument();
  });

  it("swaps Reload for Stop while the tab loads", async () => {
    const { emit, inputs } = setup();
    await emit(
      state({ tabs: [{ ...(state().tabs[0] as BrowserLiveState["tabs"][number]), loading: true }] }),
    );
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(inputs).toEqual([{ type: "take" }, { type: "history", action: "stop" }]);
  });

  it("takes the shortcuts from the address bar too, but leaves Alt+arrows to the text field", async () => {
    const { emit, inputs } = setup();
    await emit(state({ controller: { personId: "usr_sam" } }));
    const address = screen.getByRole("textbox", { name: "Address" });
    await userEvent.click(address);
    await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    expect(inputs).toEqual([]);
    await userEvent.keyboard("{Control>}r{/Control}");
    await userEvent.keyboard("{Control>}t{/Control}");
    await userEvent.keyboard("{Control>}w{/Control}");
    expect(inputs).toEqual([
      { type: "history", action: "reload" },
      { type: "new_tab" },
      { type: "close_tab", tabId: "t1" },
    ]);
  });

  describe("clicking into the picture", () => {
    const click = async (canvas: HTMLElement) => {
      canvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 390, height: 844, right: 390, bottom: 844, x: 0, y: 0 }) as DOMRect;
      (canvas as HTMLCanvasElement).width = 390;
      (canvas as HTMLCanvasElement).height = 844;
      await act(async () => {
        canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 5, clientY: 5 }));
        canvas.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: 5, clientY: 5 }));
      });
    };

    it("takes control first, then sends the click, when nobody has it", async () => {
      const { emit, inputs, binary } = setup();
      await emit(state());
      await binary(encodeLiveFrame("s1", frame()));
      await click(screen.getByRole("img", { name: /agent browser/ }));
      expect(
        inputs.map((i) => (i as { type: string; action?: string }).action ?? (i as { type: string }).type),
      ).toEqual(["take", "down", "up"]);
    });

    it("does nothing while someone else has control, a job waits for a person, or a job is working", async () => {
      const { emit, inputs, binary } = setup();
      await emit(state({ controller: { personId: "usr_priya" } }));
      await binary(encodeLiveFrame("s1", frame()));
      const canvas = screen.getByRole("img", { name: /agent browser/ });
      await click(canvas);
      await emit(state({ handoff: { jobId: "job_a", reason: "Sign in" } }));
      await click(canvas);
      await emit(state({ acting: ["job_a"] }));
      await click(canvas);
      expect(inputs).toEqual([]);
    });

    it("does nothing for someone who may only watch", async () => {
      const { emit, inputs, binary } = setup();
      await emit(state({ canControl: false }));
      await binary(encodeLiveFrame("s1", frame()));
      await click(screen.getByRole("img", { name: /agent browser/ }));
      expect(inputs).toEqual([]);
    });
  });

  describe("when something is wrong", () => {
    it("offers Try again when the browser couldn't start", async () => {
      const { emit, inputs } = setup();
      await emit(
        state({ status: "unavailable", reason: "Chromium is not installed in this space's image." }),
      );
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(inputs).toEqual([{ type: "take" }, { type: "new_tab" }]);
    });

    it("says the connection is lost, turns the chrome off and offers a reload", async () => {
      const { emit, inputs, setStatus } = setup();
      await emit(state());
      await setStatus("reconnecting");
      expect(screen.getByText(/Connection lost/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Address" })).toHaveAttribute("readonly");
      expect(screen.getByRole("button", { name: "Back" })).toBeDisabled();
      await userEvent.click(screen.getByRole("button", { name: "New tab" }));
      expect(inputs).toEqual([]);
      await setStatus("open");
      expect(screen.queryByText(/Connection lost/)).toBeNull();
    });

    it("says in one line who has control", async () => {
      const { emit } = setup();
      await emit(state({ controller: { personId: "usr_priya" } }));
      expect(screen.getByText("Someone else has control")).toBeInTheDocument();
      await emit(state());
      expect(screen.getByText("No one has control")).toBeInTheDocument();
      await emit(state({ controller: { personId: "usr_sam" } }));
      expect(screen.getByText("You have control")).toBeInTheDocument();
    });
  });

  it("shows its own new-tab page over a blank tab, which searches words and opens addresses", async () => {
    const { emit, inputs } = setup();
    const blank = {
      tabId: "t2",
      url: "about:blank",
      title: "",
      active: true,
      owner: "person:usr_sam",
      device: "desktop" as const,
    };
    await emit(state({ watching: "t2", tabs: [...state().tabs, blank] }));
    expect(screen.getByRole("tab", { name: /New tab/ })).toBeInTheDocument();
    const box = screen.getByRole("textbox", { name: "Search or enter an address" });
    await userEvent.type(box, "garden shop roses{Enter}");
    expect(inputs).toEqual([
      { type: "take" },
      { type: "navigate", url: "https://duckduckgo.com/?q=garden%20shop%20roses" },
    ]);
    await userEvent.clear(box);
    await userEvent.type(box, "crm.example.org/deals{Enter}");
    expect(inputs.at(-1)).toEqual({ type: "navigate", url: "crm.example.org/deals" });
    // Once the tab has gone somewhere the page is gone.
    await emit(
      state({ watching: "t2", tabs: [...state().tabs, { ...blank, url: "https://crm.example.org/deals" }] }),
    );
    expect(screen.queryByRole("textbox", { name: "Search or enter an address" })).toBeNull();
  });

  it("focuses the address when a new tab is the watched tab", async () => {
    const { emit } = setup();
    await emit(state({ controller: { personId: "usr_sam" } }));
    await userEvent.click(screen.getByRole("button", { name: "New tab" }));
    await emit(
      state({
        controller: { personId: "usr_sam" },
        watching: "t2",
        tabs: [
          ...state().tabs,
          {
            tabId: "t2",
            url: "about:blank",
            title: "",
            active: true,
            owner: "person:usr_sam",
            device: "mobile",
          },
        ],
      }),
    );
    const address = screen.getByRole("textbox", { name: "Address" });
    expect(address).toHaveFocus();
    expect(address).toHaveValue("");
  });

  it("handles the browser shortcuts itself while the view has focus, and never sends them to the page", async () => {
    const { emit, inputs, binary } = setup();
    await emit(state({ controller: { personId: "usr_sam" } }));
    await binary(encodeLiveFrame("s1", frame()));
    const canvas = screen.getByRole("img", { name: /agent browser/i });
    canvas.focus();
    inputs.length = 0;
    await userEvent.keyboard("{Control>}l{/Control}");
    expect(screen.getByRole("textbox", { name: "Address" })).toHaveFocus();
    canvas.focus();
    await userEvent.keyboard("{Control>}t{/Control}");
    await userEvent.keyboard("{Control>}r{/Control}");
    await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}");
    await userEvent.keyboard("{Alt>}{ArrowRight}{/Alt}");
    await userEvent.keyboard("{Control>}w{/Control}");
    // The modifier keys alone still reach the page, as they always have; the shortcuts' own keys never do.
    const sent = inputs.filter((i) => !/^(Control|Alt)$/.test((i as { key?: string }).key ?? ""));
    expect(sent).toEqual([
      { type: "new_tab" },
      { type: "history", action: "reload" },
      { type: "history", action: "back" },
      { type: "history", action: "forward" },
      { type: "close_tab", tabId: "t1" },
    ]);
  });
});

it("shows a page prompt in place and sends the controller's answer", async () => {
  const t = setup();
  t.emit(
    state({
      controller: { personId: "usr_sam" },
      dialog: { kind: "prompt", message: "Name the plant", defaultPrompt: "Rose" },
    }),
  );
  const answer = screen.getByRole("textbox", { name: "Answer" });
  expect(answer).toHaveValue("Rose");
  await userEvent.clear(answer);
  await userEvent.type(answer, "Tulip");
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(t.inputs).toContainEqual({ type: "dialog", accept: true, promptText: "Tulip" });
});

it("shows the intercepted chooser and sends space file paths, including cancellation", async () => {
  const t = setup();
  t.emit(state({ controller: { personId: "usr_sam" }, fileChooser: { multiple: true } }));
  await userEvent.type(screen.getByRole("textbox", { name: "Space file paths" }), "/work/plant.txt");
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(t.inputs).toContainEqual({ type: "files", paths: ["/work/plant.txt"] });
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(t.inputs).toContainEqual({ type: "files", paths: [] });
});
