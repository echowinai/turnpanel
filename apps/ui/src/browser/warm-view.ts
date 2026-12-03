import type { Topic } from "@turnpanel/api";
import {
  type BrowserInput,
  type BrowserLiveState,
  browserLiveEvent,
  decodeLiveFrame,
  liveFrameSub,
} from "@turnpanel/api/browser-live";
import type { Channel, StreamClient } from "../api/stream";
import { isLowSpecDevice } from "../design/device";
import { canvasSizeFor, LiveDecoder } from "./frames";
import type { Codecs } from "./useBrowserLive";

/** Internal limits, shared by every browser surface. No frames are persisted to disk. */
export const WARM_BROWSER_LIMITS = {
  hiddenMs: 5 * 60_000,
  warmViews: 1,
  snapshots: 3,
  lowBattery: 0.15,
  memoryFraction: 0.85,
};
type Listener = { canvas: HTMLCanvasElement; changed(): void };
type Battery = EventTarget & { charging: boolean; level: number };
type Connection = EventTarget & { saveData?: boolean; metered?: boolean };
const entries: WarmBrowserView[] = [];

/** One space's decoder, subscription and last painted frame, independent of a mounted React view. */
export class WarmBrowserView {
  state: BrowserLiveState | null = null;
  notice: string | null = null;
  cursor = "default";
  seen = false;
  live = false;
  error: string | null = null;
  private pictureTimer: ReturnType<typeof setTimeout> | undefined;
  private recoveryAttempts = 0;

  retry = (): void => {
    this.recoveryAttempts = 0;
    this.error = null;
    this.release();
    this.open();
    this.armPictureTimeout();
    this.changed();
  };

  private armPictureTimeout(): void {
    clearTimeout(this.pictureTimer);
    if (this.paused || this.error) return;
    this.pictureTimer = setTimeout(() => {
      if (this.paused) return;
      this.live = false;
      if (this.recoveryAttempts++ === 0) {
        // A fresh subscription reattaches capture and requests the current picture.
        this.release();
        this.open();
        this.armPictureTimeout();
      } else {
        this.error = "The browser picture did not arrive. Retry the stream or restart the browser.";
        console.warn("Browser stream stalled", { spaceId: this.spaceId, watching: this.state?.watching });
      }
      this.changed();
    }, 4000);
  }
  readonly canvas = document.createElement("canvas");
  readonly listeners = new Set<Listener>();
  private channel: Channel | null = null;
  private decoder: LiveDecoder | null = null;
  private paused = true;
  private generation = 0;
  private jpegToken = 0;
  private jpegInFlight = false;
  private pendingJpeg: { frame: NonNullable<ReturnType<typeof decodeLiveFrame>>; generation: number } | null =
    null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private offStatus: (() => void) | undefined;
  private lastKey = -Infinity;
  private hiddenAt = 0;
  private battery: Battery | undefined;
  private cleanupEnvironment: (() => void) | undefined;

  constructor(
    readonly stream: StreamClient,
    readonly spaceId: string,
    readonly person: string | undefined,
    readonly codecs: Codecs | null,
  ) {}

  attach(listener: Listener): () => void {
    this.listeners.add(listener);
    // Layout effect: copy the retained pixels before the browser can paint the newly mounted canvas.
    this.copy(listener.canvas);
    this.updateVisibility();
    this.watchEnvironment();
    return () => {
      this.listeners.delete(listener);
      this.updateVisibility();
      trimViews();
    };
  }

  send = (input: BrowserInput | { type: "keyframe" }): void => {
    if (!this.paused) this.channel?.input(input);
  };

  private changed(): void {
    for (const listener of this.listeners) listener.changed();
  }

  private copy(canvas: HTMLCanvasElement): void {
    if (!this.seen) return;
    if (canvas.width !== this.canvas.width) canvas.width = this.canvas.width;
    if (canvas.height !== this.canvas.height) canvas.height = this.canvas.height;
    canvas.getContext("2d")?.drawImage(this.canvas, 0, 0);
  }

  /**
   * Decodes at most one JPEG at a time so slow CPUs never queue overlapping ImageBitmap decodes:
   * frames arriving while a decode runs replace `pendingJpeg`, so only the newest picture is decoded next.
   */
  private enqueueJpeg(frame: NonNullable<ReturnType<typeof decodeLiveFrame>>, generation: number): void {
    if (this.jpegInFlight) {
      this.pendingJpeg = { frame, generation };
      return;
    }
    this.jpegInFlight = true;
    const token = ++this.jpegToken;
    const payload = frame.payload.slice();
    void createImageBitmap(new Blob([payload.buffer], { type: "image/jpeg" }))
      .then(
        (bitmap) => {
          try {
            if (generation !== this.generation || token !== this.jpegToken) return;
            const size = canvasSizeFor(frame, bitmap);
            this.paint(bitmap, size.width, size.height);
          } finally {
            bitmap.close();
          }
        },
        () => undefined,
      )
      .finally(() => {
        this.jpegInFlight = false;
        const next = this.pendingJpeg;
        this.pendingJpeg = null;
        if (next && !this.paused && next.generation === this.generation)
          this.enqueueJpeg(next.frame, next.generation);
      });
  }

  private paint(source: CanvasImageSource, width: number, height: number): void {
    if (this.paused) return;
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    this.canvas.getContext("2d")?.drawImage(source, 0, 0, width, height);
    clearTimeout(this.pictureTimer);
    this.pictureTimer = undefined;
    this.error = null;
    this.recoveryAttempts = 0;
    this.seen = this.live = true;
    if (this.state?.video === "h264") this.armPictureTimeout();
    for (const listener of this.listeners) this.copy(listener.canvas);
    this.changed();
  }

  private open(): void {
    if (this.channel) return;
    const generation = ++this.generation;
    const decoder = this.codecs
      ? new LiveDecoder({
          create: this.codecs.createDecoder,
          chunk: this.codecs.chunk,
          onPicture: (picture, size, seq) => {
            try {
              if (generation !== this.generation) return;
              const { width, height } = canvasSizeFor(size, {
                width: picture.displayWidth,
                height: picture.displayHeight,
              });
              this.paint(picture as unknown as CanvasImageSource, width, height);
              // Said for every picture, as soon as it is on the canvas: the server measures how long frames take to
              // get here, and a delay added by batching these would look like congestion.
              if (seq > 0) this.send({ type: "ack", seq });
            } finally {
              picture.close();
            }
          },
          needKeyframe: () => {
            if (Date.now() - this.lastKey < 500) return;
            this.lastKey = Date.now();
            this.send({ type: "keyframe" });
          },
        })
      : null;
    this.decoder = decoder;
    this.channel = this.stream.open(`browser:${this.spaceId}` as Topic, {
      onEvent: (raw) => {
        if (generation !== this.generation) return;
        const event = browserLiveEvent.safeParse(raw);
        if (!event.success) return;
        const data = event.data;
        if (data.type === "state") {
          if (!decoder && data.video === "h264") this.channel?.input({ type: "video", codec: "jpeg" });
          // Replayed after a socket reconnect: restore pause before the source keeps producing frames.
          if (this.paused) this.channel?.input({ type: "pause", paused: true });
          const previous = this.state;
          this.state = data;
          if (
            data.status === "running" &&
            data.tabs.length &&
            (previous?.status !== "running" ||
              previous.watching !== data.watching ||
              previous.pictureVersion !== data.pictureVersion ||
              !this.live)
          ) {
            if (previous?.watching !== data.watching || previous?.pictureVersion !== data.pictureVersion) {
              this.live = false;
              this.error = null;
              this.recoveryAttempts = 0;
              this.armPictureTimeout();
            } else if (!this.pictureTimer) this.armPictureTimeout();
          }
          if (data.status !== "running" || !data.tabs.length) {
            clearTimeout(this.pictureTimer);
            this.pictureTimer = undefined;
          }
          if (data.status === "stopped" || (data.status === "running" && !data.tabs.length))
            this.seen = false;
        } else if (data.type === "cursor") this.cursor = data.cursor;
        else {
          if (data.code === "renderer_crashed" || data.code === "stream_failed") {
            this.live = false;
            this.armPictureTimeout();
          }
          this.notice = data.message;
          clearTimeout(this.noticeTimer);
          this.noticeTimer = setTimeout(() => {
            this.notice = null;
            this.changed();
          }, 6000);
        }
        this.changed();
      },
      onBinary: (bytes, sub) => {
        if (this.paused || generation !== this.generation || liveFrameSub(bytes) !== sub) return;
        const frame = decodeLiveFrame(bytes);
        if (!frame) return;
        if (frame.codec === "h264") decoder?.push(frame);
        else {
          this.enqueueJpeg(frame, generation);
        }
      },
    });
    this.offStatus = this.stream.onStatusChange((status) => {
      if (status !== "open") {
        this.live = false;
        this.armPictureTimeout();
        this.changed();
      }
    });
    this.armPictureTimeout();
    this.watchEnvironment();
  }

  private watchEnvironment(): void {
    if (this.cleanupEnvironment) return;
    const generation = this.generation;
    const connection = (navigator as Navigator & { connection?: Connection }).connection;
    const visibility = () => {
      this.updateVisibility();
      trimViews();
    };
    const pressure = () => {
      if (this.paused) this.release();
    };
    document.addEventListener("visibilitychange", visibility);
    document.addEventListener("resume", visibility);
    window.addEventListener("pageshow", visibility);
    const freeze = () => this.release();
    window.addEventListener("memorypressure", pressure);
    document.addEventListener("freeze", freeze);
    window.addEventListener("pagehide", freeze);
    const batteryApi = navigator as Navigator & { getBattery?: () => Promise<Battery> };
    void batteryApi.getBattery?.().then(
      (battery) => {
        if (generation !== this.generation) return;
        this.battery = battery;
        battery.addEventListener("chargingchange", visibility);
        battery.addEventListener("levelchange", visibility);
        this.updateVisibility();
      },
      () => undefined,
    );
    connection?.addEventListener("change", visibility);
    this.cleanupEnvironment = () => {
      document.removeEventListener("visibilitychange", visibility);
      document.removeEventListener("resume", visibility);
      window.removeEventListener("pageshow", visibility);
      window.removeEventListener("memorypressure", pressure);
      document.removeEventListener("freeze", freeze);
      window.removeEventListener("pagehide", freeze);
      this.battery?.removeEventListener("chargingchange", visibility);
      this.battery?.removeEventListener("levelchange", visibility);
      this.battery = undefined;
      connection?.removeEventListener("change", visibility);
    };
  }

  private updateVisibility(): void {
    const paused = this.listeners.size === 0 || document.visibilityState === "hidden";
    if (!paused) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.paused = false;
      this.hiddenAt = 0;
      touch(this);
      const wasOpen = this.channel !== null;
      this.open();
      if (wasOpen) {
        this.channel?.input({ type: "pause", paused: false });
        if (!this.live) this.armPictureTimeout();
      }
    } else if (!this.paused) {
      this.paused = true;
      clearTimeout(this.pictureTimer);
      this.pictureTimer = undefined;
      this.live = false;
      ++this.jpegToken;
      this.pendingJpeg = null;
      this.hiddenAt = Date.now();
      this.channel?.input({ type: "pause", paused: true });
      this.timer = setTimeout(() => this.release(), WARM_BROWSER_LIMITS.hiddenMs);
    }
    const connection = (navigator as Navigator & { connection?: Connection }).connection;
    const memory = (
      performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }
    ).memory;
    const constrained =
      (this.battery && !this.battery.charging && this.battery.level <= WARM_BROWSER_LIMITS.lowBattery) ||
      (memory && memory.usedJSHeapSize / memory.jsHeapSizeLimit >= WARM_BROWSER_LIMITS.memoryFraction);
    if (
      paused &&
      (constrained ||
        connection?.saveData ||
        connection?.metered ||
        (this.hiddenAt && Date.now() - this.hiddenAt >= WARM_BROWSER_LIMITS.hiddenMs))
    )
      this.release();
    this.changed();
  }

  /** Release expensive resources, retaining just the last canvas for a normal reconnect. */
  release(): void {
    clearTimeout(this.pictureTimer);
    this.pictureTimer = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.noticeTimer);
    this.timer = this.noticeTimer = undefined;
    ++this.generation;
    ++this.jpegToken;
    this.pendingJpeg = null;
    this.channel?.close();
    this.channel = null;
    this.decoder?.close();
    this.decoder = null;
    this.offStatus?.();
    this.offStatus = undefined;
    if (this.listeners.size === 0) {
      this.cleanupEnvironment?.();
      this.cleanupEnvironment = undefined;
    }
    this.live = false;
    this.changed();
  }

  dispose(): void {
    this.release();
    this.cleanupEnvironment?.();
    this.cleanupEnvironment = undefined;
    this.canvas.width = this.canvas.height = 0;
  }

  get warm(): boolean {
    return this.channel !== null && this.paused;
  }
}

function touch(view: WarmBrowserView): void {
  const at = entries.indexOf(view);
  if (at >= 0) entries.splice(at, 1);
  entries.push(view);
}
function trimViews(): void {
  const hidden = entries.filter((view) => view.listeners.size === 0);
  const warm = entries.filter((view) => view.warm);
  const maxSnapshots = isLowSpecDevice()
    ? Math.min(1, WARM_BROWSER_LIMITS.snapshots)
    : WARM_BROWSER_LIMITS.snapshots;
  for (const view of warm.slice(0, Math.max(0, warm.length - WARM_BROWSER_LIMITS.warmViews))) view.release();
  for (const view of hidden.slice(0, Math.max(0, hidden.length - maxSnapshots))) {
    view.dispose();
    entries.splice(entries.indexOf(view), 1);
  }
}
export function browserView(
  stream: StreamClient,
  spaceId: string,
  person: string | undefined,
  codecs: Codecs | null,
): WarmBrowserView {
  // Identity and connection boundaries never share retained pixels or permissions.
  for (const view of [...entries]) {
    if (view.stream === stream && view.person !== person) {
      view.dispose();
      entries.splice(entries.indexOf(view), 1);
    }
  }
  let view = entries.find(
    (entry) =>
      entry.stream === stream &&
      entry.spaceId === spaceId &&
      entry.person === person &&
      entry.codecs === codecs,
  );
  if (!view) {
    view = new WarmBrowserView(stream, spaceId, person, codecs);
    entries.push(view);
  }
  return view;
}

/** Called when the owning app connection ends, and by isolated UI tests. */
export function forgetBrowserViews(stream?: StreamClient): void {
  for (const view of [...entries])
    if (!stream || view.stream === stream) {
      view.dispose();
      entries.splice(entries.indexOf(view), 1);
    }
}
