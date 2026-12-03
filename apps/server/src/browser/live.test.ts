import type { BrowserLiveEvent, LiveFrame } from "@turnpanel/api/browser-live";
import { describe, expect, it } from "vitest";
import type { RawFrame } from "./backend.js";
import { jpegSize, LiveRelay, type LiveViewer, QUALITY_LEVELS, screencastFrameFits } from "./live.js";

/** The start of a baseline JPEG: SOI, an APP0 segment, then SOF0 with the size. */
const jpeg = (width: number, height: number) =>
  Uint8Array.from([
    ...[0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8],
    ...[height >> 8, height & 255, width >> 8, width & 255, 3, 0, 0, 0],
  ]);

describe("screencast frames", () => {
  it("reads a JPEG's size from its frame header", () => {
    expect(jpegSize(jpeg(1280, 800))).toEqual({ width: 1280, height: 800 });
    expect(jpegSize(Uint8Array.from([1, 2, 3]))).toBeNull();
  });

  it("takes only frames of the tab's current viewport, at its shape", () => {
    const desktop = { width: 1280, height: 800 };
    expect(screencastFrameFits({ deviceWidth: 1280, deviceHeight: 800 }, jpeg(1280, 800), desktop)).toBe(
      true,
    );
    // Painted before the switch to desktop, arriving after it.
    expect(screencastFrameFits({ deviceWidth: 390, deviceHeight: 844 }, jpeg(390, 844), desktop)).toBe(false);
    // The new size, but the old picture squeezed into it (seen from Chromium just after a switch).
    expect(screencastFrameFits({ deviceWidth: 1280, deviceHeight: 800 }, jpeg(370, 800), desktop)).toBe(
      false,
    );
    // A scaled old frame may have the right aspect ratio but still the wrong pixel size.
    expect(screencastFrameFits({ deviceWidth: 1280, deviceHeight: 800 }, jpeg(640, 400), desktop)).toBe(
      false,
    );
    // From before a resize of a desktop tab.
    expect(
      screencastFrameFits({ deviceWidth: 900, deviceHeight: 600 }, jpeg(900, 600), {
        width: 1100,
        height: 700,
      }),
    ).toBe(false);
  });
});

class Viewer implements LiveViewer {
  personId = "usr_sam";
  frames: LiveFrame[] = [];
  events: BrowserLiveEvent[] = [];
  backlog = 0;
  sendEvent(e: BrowserLiveEvent) {
    this.events.push(e);
  }
  sendFrame(f: LiveFrame) {
    this.frames.push(f);
  }
  buffered() {
    return this.backlog;
  }
}

const frame = (keyframe: boolean, n = 0): RawFrame => ({
  codec: "h264",
  keyframe,
  captureTime: 1000 + n,
  width: 1280,
  height: 800,
  payload: new Uint8Array([n]),
});

function setup() {
  const calls = { keyframes: 0, active: [] as boolean[], quality: [] as { bitrate: number; fps: number }[] };
  let t = 10_000;
  const relay = new LiveRelay({
    requestKeyframe: () => {
      calls.keyframes++;
    },
    onActive: (a) => calls.active.push(a),
    onQuality: (q) => calls.quality.push(q),
    now: () => t,
  });
  return { relay, calls, advance: (ms: number) => (t += ms) };
}

describe("LiveRelay", () => {
  it("starts the encoder with the first viewer and stops it with the last", () => {
    const { relay, calls } = setup();
    const remove = relay.add(new Viewer());
    const second = relay.add(new Viewer());
    expect(calls.active).toEqual([true]);
    remove();
    expect(calls.active).toEqual([true]);
    second();
    expect(calls.active).toEqual([true, false]);
  });

  it("gives a new viewer the newest keyframe and the frames since, at once", () => {
    const { relay } = setup();
    relay.add(new Viewer());
    relay.publish(frame(true, 1));
    relay.publish(frame(false, 2));
    relay.publish(frame(true, 3));
    relay.publish(frame(false, 4));
    const late = new Viewer();
    relay.add(late);
    expect(late.frames.map((f) => f.payload[0])).toEqual([3, 4]);
    expect(late.frames[0]?.keyframe).toBe(true);
  });

  it("asks for a keyframe when a viewer arrives and there is nothing to show yet, and waits for it", () => {
    const { relay, calls } = setup();
    const v = new Viewer();
    relay.add(v);
    expect(calls.keyframes).toBe(1);
    relay.publish(frame(false, 1));
    expect(v.frames).toHaveLength(0);
    relay.publish(frame(true, 2));
    expect(v.frames.map((f) => f.payload[0])).toEqual([2]);
  });

  it("numbers frames per space, so a viewer can see its own gaps", () => {
    const { relay } = setup();
    const v = new Viewer();
    relay.add(v);
    relay.publish(frame(true, 1));
    relay.publish(frame(false, 2));
    expect(v.frames.map((f) => f.seq)).toEqual([1, 2]);
  });

  it("drops frames for a viewer that is too far behind, resumes it at the next keyframe, and leaves the others alone", () => {
    const { relay, calls, advance } = setup();
    const fast = new Viewer();
    const slow = new Viewer();
    relay.add(fast);
    relay.add(slow);
    relay.publish(frame(true, 1));
    advance(1000);
    slow.backlog = 10_000_000;
    relay.publish(frame(false, 2));
    relay.publish(frame(false, 3));
    slow.backlog = 0;
    relay.publish(frame(false, 4));
    expect(slow.frames.map((f) => f.payload[0])).toEqual([1]);
    expect(fast.frames.map((f) => f.payload[0])).toEqual([1, 2, 3, 4]);
    expect(calls.keyframes).toBeGreaterThan(1);
    relay.publish(frame(true, 5));
    expect(slow.frames.map((f) => f.payload[0])).toEqual([1, 5]);
  });

  it("steps quality down after drops and up again after five quiet seconds", () => {
    const { relay, calls, advance } = setup();
    const v = new Viewer();
    relay.add(v);
    relay.publish(frame(true, 1));
    v.backlog = 10_000_000;
    relay.publish(frame(false, 2));
    relay.tick();
    expect(calls.quality.at(-1)).toEqual(QUALITY_LEVELS[1]);
    v.backlog = 0;
    advance(2000);
    relay.tick();
    expect(calls.quality).toHaveLength(1);
    advance(4000);
    relay.tick();
    expect(calls.quality.at(-1)).toEqual(QUALITY_LEVELS[0]);
  });

  it("never goes below the cheapest level", () => {
    const { relay, calls, advance } = setup();
    const v = new Viewer();
    relay.add(v);
    for (let i = 0; i < 20; i++) {
      v.backlog = 0;
      relay.publish(frame(true, i));
      v.backlog = 10_000_000;
      relay.publish(frame(false, i));
      advance(600);
      relay.tick();
    }
    expect(calls.quality.at(-1)).toEqual(QUALITY_LEVELS.at(-1));
  });

  it("forgets the picture on reset and asks for a fresh keyframe", () => {
    const { relay, calls, advance } = setup();
    const v = new Viewer();
    relay.add(v);
    relay.publish(frame(true, 1));
    advance(1000);
    relay.reset();
    expect(calls.keyframes).toBeGreaterThan(1);
    const late = new Viewer();
    relay.add(late);
    expect(late.frames).toHaveLength(0);
  });

  it("keeps the picture up to date while the source lingers, so a viewer who comes straight back sees it at once", () => {
    const { relay, calls } = setup();
    const remove = relay.add(new Viewer());
    relay.publish(frame(true, 1));
    remove();
    // Nobody watches, the source has not stopped yet, and the page changes once.
    relay.publish(frame(true, 2));
    relay.publish(frame(false, 3));
    const keyframesBefore = calls.keyframes;
    const back = new Viewer();
    relay.add(back);
    expect(back.frames.map((f) => f.payload[0])).toEqual([2, 3]);
    expect(calls.keyframes).toBe(keyframesBefore);
  });

  it("forgets the picture once the source stops", () => {
    const { relay } = setup();
    const remove = relay.add(new Viewer());
    relay.publish(frame(true, 1));
    remove();
    relay.clear();
    relay.publish(frame(true, 2));
    const later = new Viewer();
    relay.add(later);
    expect(later.frames).toHaveLength(0);
  });

  it("asks for a picture for every viewer that arrives to nothing, however soon after the last request", () => {
    const { relay, calls, advance } = setup();
    const first = relay.add(new Viewer());
    expect(calls.keyframes).toBe(1);
    first();
    relay.clear();
    advance(100);
    relay.add(new Viewer());
    expect(calls.keyframes).toBe(2);
  });

  it("does nothing while nobody watches", () => {
    const { relay } = setup();
    relay.publish(frame(true, 1));
    const v = new Viewer();
    relay.add(v);
    expect(v.frames).toHaveLength(0);
  });

  describe("acknowledgements", () => {
    /** Sends a frame and has the viewer acknowledge it `latency` ms later. */
    const roundTrip = (
      relay: LiveRelay,
      v: Viewer,
      advance: (ms: number) => number,
      n: number,
      latency: number,
      key = false,
    ) => {
      relay.publish(frame(key, n));
      advance(latency);
      relay.ack(v, v.frames.at(-1)?.seq ?? 0);
    };

    it("steps down when frames reach the screen late, though nothing was dropped", () => {
      const { relay, calls, advance } = setup();
      const v = new Viewer();
      relay.add(v);
      // A quick path sets the baseline, then the path slows to 80 ms.
      roundTrip(relay, v, advance, 1, 5, true);
      for (let n = 2; n < 12; n++) roundTrip(relay, v, advance, n, 5);
      for (let n = 12; n < 30; n++) roundTrip(relay, v, advance, n, 80);
      relay.tick();
      expect(calls.quality.at(-1)).toEqual(QUALITY_LEVELS[1]);
    });

    it("stays where it is while frames arrive promptly", () => {
      const { relay, calls, advance } = setup();
      const v = new Viewer();
      relay.add(v);
      roundTrip(relay, v, advance, 1, 40, true);
      for (let n = 2; n < 60; n++) roundTrip(relay, v, advance, n, 40);
      relay.tick();
      // A slow path that is steady is the baseline, not congestion.
      expect(calls.quality).toHaveLength(0);
    });

    it("does not step up while frames are still queueing", () => {
      const { relay, calls, advance } = setup();
      const v = new Viewer();
      relay.add(v);
      roundTrip(relay, v, advance, 1, 5, true);
      for (let n = 2; n < 12; n++) roundTrip(relay, v, advance, n, 5);
      for (let n = 12; n < 30; n++) roundTrip(relay, v, advance, n, 80);
      relay.tick();
      expect(calls.quality).toHaveLength(1);
      // Quiet for longer than the step-up wait, but each frame still waits 25 ms more than the quickest.
      for (let i = 0; i < 12; i++) {
        for (let n = 0; n < 4; n++) roundTrip(relay, v, advance, 100 + i * 4 + n, 5 + 25);
        advance(600);
        relay.tick();
      }
      expect(calls.quality).toHaveLength(1);
      // Once they are prompt again it recovers.
      for (let n = 0; n < 40; n++) roundTrip(relay, v, advance, 200 + n, 5);
      advance(6000);
      relay.tick();
      expect(calls.quality.at(-1)).toEqual(QUALITY_LEVELS[0]);
    });

    it("does not count the frames a new viewer is sent to catch up", () => {
      const { relay, calls, advance } = setup();
      relay.add(new Viewer());
      relay.publish(frame(true, 1));
      for (let n = 2; n < 20; n++) relay.publish(frame(false, n));
      const late = new Viewer();
      relay.add(late);
      expect(late.frames).toHaveLength(19);
      // It shows the backlog over the next second, which is the catch-up and not congestion.
      advance(1000);
      relay.ack(late, 19);
      relay.tick();
      expect(calls.quality).toHaveLength(0);
    });

    it("ignores an acknowledgement from a viewer it does not know, or for a frame it did not send", () => {
      const { relay, calls, advance } = setup();
      const v = new Viewer();
      relay.add(v);
      relay.publish(frame(true, 1));
      advance(500);
      relay.ack(new Viewer(), 1);
      relay.ack(v, 99);
      relay.tick();
      expect(calls.quality).toHaveLength(0);
    });

    it("forgets the queueing of a viewer that was dropped back to a keyframe", () => {
      const { relay, calls, advance } = setup();
      const v = new Viewer();
      relay.add(v);
      roundTrip(relay, v, advance, 1, 5, true);
      for (let n = 2; n < 8; n++) roundTrip(relay, v, advance, n, 5);
      relay.publish(frame(false, 8));
      v.backlog = 10_000_000;
      relay.publish(frame(false, 9)); // dropped: the viewer waits for a keyframe
      v.backlog = 0;
      advance(5000);
      relay.ack(v, 8); // a late acknowledgement for a frame from before the drop
      relay.tick();
      expect(calls.quality).toHaveLength(1);
      advance(1000);
      relay.tick();
      expect(calls.quality).toHaveLength(1);
    });
  });
});
