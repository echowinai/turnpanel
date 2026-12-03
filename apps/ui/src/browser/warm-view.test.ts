import { type BrowserLiveState, encodeLiveFrame, type LiveFrame } from "@turnpanel/api/browser-live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Channel, StreamClient } from "../api/stream";
import type { Codecs } from "./useBrowserLive";
import { browserView, forgetBrowserViews, WARM_BROWSER_LIMITS } from "./warm-view";

const state: BrowserLiveState = {
  type: "state",
  status: "running",
  tabs: [
    {
      tabId: "t1",
      title: "Shop",
      url: "https://shop.example.org",
      owner: "job_a",
      device: "mobile",
      active: true,
    },
  ],
  watching: "t1",
  video: "h264",
  controller: null,
  handoff: null,
  canControl: true,
};
const frame: LiveFrame = {
  seq: 1,
  keyframe: true,
  codec: "h264",
  width: 390,
  height: 844,
  captureTime: 1,
  payload: Uint8Array.from([0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0, 0, 1, 0x65, 1]),
};
function setup() {
  const channels: {
    channel: Channel;
    event(raw: unknown): void;
    binary(raw: Uint8Array, id: string): void;
  }[] = [];
  const statusListeners = new Set<(status: string) => void>();
  const stream = {
    open: vi.fn((_topic, handlers) => {
      const channel = { id: `s${channels.length}`, input: vi.fn(), close: vi.fn(), sendBinary: vi.fn() };
      channels.push({ channel, event: handlers.onEvent, binary: handlers.onBinary });
      return channel;
    }),
    onStatusChange: (listener: (status: string) => void) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  } as unknown as StreamClient;
  const decoders: { close: ReturnType<typeof vi.fn>; decode: ReturnType<typeof vi.fn> }[] = [];
  const codecs: Codecs = {
    createDecoder: (output) => {
      const decoder = {
        state: "configured" as const,
        decodeQueueSize: 0,
        configure: vi.fn(),
        reset: vi.fn(),
        close: vi.fn(),
        decode: vi.fn(() => output({ displayWidth: 390, displayHeight: 844, close: vi.fn() })),
      };
      decoders.push(decoder);
      return decoder;
    },
    chunk: (init) => init,
  };
  const get = (space = "spc_a", person = "usr_sam") => browserView(stream, space, person, codecs);
  const listener = () => ({ canvas: document.createElement("canvas"), changed: vi.fn() });
  const sendFrame = (index = 0, seq = 1) => {
    const c = channels[index];
    if (c) c.binary(encodeLiveFrame(c.channel.id, { ...frame, seq }), c.channel.id);
  };
  return { stream, channels, get, listener, sendFrame, decoders, statusListeners };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});
afterEach(() => {
  forgetBrowserViews();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("warm browser views", () => {
  it("retains the subscription, decoder and pixels across surfaces and resumes without a blank canvas", () => {
    const t = setup();
    const view = t.get();
    const detach = view.attach(t.listener());
    t.channels[0]?.event(state);
    t.sendFrame();
    expect(view.seen).toBe(true);
    detach();
    expect(t.channels[0]?.channel.input).toHaveBeenLastCalledWith({ type: "pause", paused: true });
    expect(t.channels[0]?.channel.close).not.toHaveBeenCalled();
    expect(t.decoders[0]?.close).not.toHaveBeenCalled();
    t.sendFrame(0, 2);
    expect(t.decoders[0]?.decode).toHaveBeenCalledTimes(1);
    const next = t.listener();
    const resumed = t.get();
    expect(resumed).toBe(view);
    resumed.attach(next);
    expect(next.canvas.width).toBe(390);
    expect(next.canvas.height).toBe(844);
    expect(next.canvas.getContext("2d")?.drawImage).toHaveBeenCalledWith(view.canvas, 0, 0);
    expect(t.stream.open).toHaveBeenCalledTimes(1);
    expect(t.channels[0]?.channel.input).toHaveBeenLastCalledWith({ type: "pause", paused: false });
    expect(view.live).toBe(false);
    t.sendFrame(0, 3);
    expect(view.live).toBe(true);
  });
  it("tells the server which frame it has put on screen, for every picture, as soon as it is painted", () => {
    const t = setup();
    const view = t.get();
    view.attach(t.listener());
    t.channels[0]?.event(state);
    const input = t.channels[0]?.channel.input as ReturnType<typeof vi.fn>;
    t.sendFrame(0, 1);
    expect(input).toHaveBeenCalledWith({ type: "ack", seq: 1 });
    t.sendFrame(0, 2);
    t.sendFrame(0, 3);
    const acks = input.mock.calls.map(([m]) => m).filter((m) => m.type === "ack");
    // No batching: a delay added here would be read by the server as congestion.
    expect(acks).toEqual([
      { type: "ack", seq: 1 },
      { type: "ack", seq: 2 },
      { type: "ack", seq: 3 },
    ]);
  });
  it("releases after five minutes, reconnects normally and keeps the last frame through a disconnect", () => {
    const t = setup();
    const view = t.get();
    const detach = view.attach(t.listener());
    t.channels[0]?.event(state);
    t.sendFrame();
    detach();
    for (const listener of t.statusListeners) listener("reconnecting");
    expect(view.seen).toBe(true);
    expect(view.live).toBe(false);
    // A reconnect while hidden restores pause even after the server forgets the old subscription.
    t.channels[0]?.event(state);
    expect(t.channels[0]?.channel.input).toHaveBeenLastCalledWith({ type: "pause", paused: true });
    vi.advanceTimersByTime(WARM_BROWSER_LIMITS.hiddenMs);
    expect(t.channels[0]?.channel.close).toHaveBeenCalledOnce();
    expect(t.decoders[0]?.close).toHaveBeenCalledOnce();
    const next = t.listener();
    view.attach(next);
    expect(next.canvas.width).toBe(390);
    expect(view.seen).toBe(true);
    expect(t.stream.open).toHaveBeenCalledTimes(2);
    t.sendFrame(1);
    expect(view.live).toBe(true);
  });
  it("keeps one hidden stream by recency and bounds retained snapshots", () => {
    const t = setup();
    const a = t.get();
    const offA = a.attach(t.listener());
    t.sendFrame();
    offA();
    const b = t.get("spc_b");
    const offB = b.attach(t.listener());
    t.sendFrame(1);
    offB();
    expect(t.channels[0]?.channel.close).toHaveBeenCalledOnce();
    expect(t.channels[1]?.channel.close).not.toHaveBeenCalled();
    expect(a.seen).toBe(true);
    for (const space of ["spc_c", "spc_d"]) {
      const view = t.get(space);
      view.attach(t.listener())();
    }
    expect(a.canvas.width).toBe(0);
  });
  it("shares simultaneous surfaces and pauses only after the last one leaves", () => {
    const t = setup();
    const view = t.get();
    const a = view.attach(t.listener());
    const b = view.attach(t.listener());
    a();
    expect(view.warm).toBe(false);
    b();
    expect(view.warm).toBe(true);
    expect(t.stream.open).toHaveBeenCalledOnce();
  });
  it("pauses the whole hidden window, expires it and resumes still-mounted surfaces", () => {
    const t = setup();
    const view = t.get();
    view.attach(t.listener());
    t.sendFrame();
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(view.warm).toBe(true);
    vi.advanceTimersByTime(WARM_BROWSER_LIMITS.hiddenMs);
    expect(t.channels[0]?.channel.close).toHaveBeenCalledOnce();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(t.stream.open).toHaveBeenCalledTimes(2);
  });
  it("releases on memory pressure and data saver while hidden", () => {
    const t = setup();
    const view = t.get();
    const off = view.attach(t.listener());
    off();
    window.dispatchEvent(new Event("memorypressure"));
    expect(t.channels[0]?.channel.close).toHaveBeenCalledOnce();
    const connection = Object.assign(new EventTarget(), { saveData: false });
    Object.defineProperty(navigator, "connection", { value: connection, configurable: true });
    const offAgain = view.attach(t.listener());
    offAgain();
    connection.saveData = true;
    connection.dispatchEvent(new Event("change"));
    expect(t.channels[1]?.channel.close).toHaveBeenCalledOnce();
    Reflect.deleteProperty(navigator, "connection");
  });
  it("releases hidden streams on low battery and discards a JPEG decode that finishes after pause", async () => {
    const battery = Object.assign(new EventTarget(), { charging: true, level: 0.1 });
    Object.defineProperty(navigator, "getBattery", {
      configurable: true,
      value: () => Promise.resolve(battery),
    });
    const t = setup();
    const view = t.get();
    const off = view.attach(t.listener());
    await Promise.resolve();
    let finish: ((bitmap: ImageBitmap) => void) | undefined;
    vi.stubGlobal(
      "createImageBitmap",
      () =>
        new Promise<ImageBitmap>((resolve) => {
          finish = resolve;
        }),
    );
    const channel = t.channels[0];
    channel?.binary(encodeLiveFrame(channel.channel.id, { ...frame, codec: "jpeg" }), channel.channel.id);
    off();
    const close = vi.fn();
    finish?.({ width: 390, height: 844, close } as unknown as ImageBitmap);
    await Promise.resolve();
    expect(close).toHaveBeenCalledOnce();
    expect(view.seen).toBe(false);
    battery.charging = false;
    battery.dispatchEvent(new Event("chargingchange"));
    expect(channel?.channel.close).toHaveBeenCalledOnce();
    Reflect.deleteProperty(navigator, "getBattery");
    vi.unstubAllGlobals();
  });
  it("never reuses retained frames or permissions for another signed-in person", () => {
    const t = setup();
    const view = t.get();
    view.attach(t.listener())();
    const other = t.get("spc_a", "usr_priya");
    expect(other).not.toBe(view);
    expect(other.state).toBeNull();
    expect(other.seen).toBe(false);
    expect(t.channels[0]?.channel.close).toHaveBeenCalledOnce();
    expect(view.canvas.width).toBe(0);
  });
});

describe("browser stream recovery", () => {
  it("reattaches once when no first picture arrives, then offers recovery instead of waiting forever", () => {
    const t = setup();
    const view = t.get();
    view.attach(t.listener());
    t.channels[0]?.event(state);
    vi.advanceTimersByTime(4000);
    expect(t.channels[0]?.channel.close).toHaveBeenCalledOnce();
    expect(t.channels).toHaveLength(2);
    vi.advanceTimersByTime(4000);
    expect(view.error).toContain("did not arrive");
    view.retry();
    expect(view.error).toBeNull();
    t.channels[2]?.event(state);
    t.sendFrame(2);
    expect(view.live).toBe(true);
    vi.advanceTimersByTime(3000);
    expect(view.error).toBeNull();
  });

  it("does not treat an unchanged JPEG page as a stalled stream", () => {
    const t = setup();
    const view = t.get();
    view.attach(t.listener());
    t.channels[0]?.event({ ...state, video: "jpeg" });
    t.sendFrame();
    vi.advanceTimersByTime(60_000);
    expect(view.error).toBeNull();
    expect(t.channels).toHaveLength(1);
  });
});
