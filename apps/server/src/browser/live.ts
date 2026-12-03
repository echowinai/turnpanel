import type { BrowserLiveEvent, LiveFrame } from "@turnpanel/api/browser-live";
import type { RawFrame } from "./backend.js";

/** One subscriber to `browser:<spaceId>`, as the relay sees it. The stream layer encodes the wire format. */
export interface LiveViewer {
  readonly personId: string;
  sendEvent(event: BrowserLiveEvent): void;
  sendFrame(frame: LiveFrame): void;
  /** Bytes the socket has accepted but not yet sent. */
  buffered(): number;
}

/** What the encoder is asked for, from best to cheapest. Quality drops before frame rate (browser.md section 3). */
export const QUALITY_LEVELS: readonly { bitrate: number; fps: number }[] = [
  { bitrate: 2500, fps: 30 },
  { bitrate: 1800, fps: 30 },
  { bitrate: 1200, fps: 30 },
  { bitrate: 800, fps: 30 },
  { bitrate: 500, fps: 30 },
  { bitrate: 500, fps: 22 },
  { bitrate: 500, fps: 15 },
];

/** A viewer further behind than this many milliseconds of video drops frames until the next keyframe. */
export const MAX_LAG_MS = 250;
/**
 * A viewer's acknowledgements say how long a frame took from the relay to its screen, and the part above the
 * quickest recent one is queueing somewhere on the path: the network, the socket's kernel buffer or a decoder that
 * cannot keep up. Above this the stream steps down, as it does for a drop; above the lower bound it does not step up.
 * (The bytes still unsent on the socket cannot see the kernel's own buffer.)
 */
export const QUEUE_CONGESTED_MS = 30;
export const QUEUE_CLEAR_MS = 15;
/** How long the quickest acknowledged frame stays the baseline, so a path that gets slower is not taken as normal. */
const BASE_WINDOW_MS = 10_000;
/** Frames sent and not yet acknowledged that are remembered per viewer. */
const MAX_TRACKED = 600;
/** How long without a drop before the encoder steps up again. */
export const STEP_UP_AFTER_MS = 5000;
/** At most this many frames since a keyframe are kept for a new viewer, so a page that never makes one cannot grow it. */
const MAX_GROUP = 600;

/** The pixel size in a JPEG's frame header (SOF0 to SOF2), or null when there is none. */
export function jpegSize(jpeg: Uint8Array): { width: number; height: number } | null {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < jpeg.length) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1] as number;
    if (marker >= 0xc0 && marker <= 0xc2) {
      const height = ((jpeg[i + 5] as number) << 8) | (jpeg[i + 6] as number);
      const width = ((jpeg[i + 7] as number) << 8) | (jpeg[i + 8] as number);
      return { width, height };
    }
    i += 2 + (((jpeg[i + 2] as number) << 8) | (jpeg[i + 3] as number));
  }
  return null;
}

/**
 * Whether a CDP screencast frame shows the tab at its current viewport, rather than one painted before a device
 * switch or a resize that arrived after it. The page's size must be the viewport's (to a pixel), and the picture
 * the same pixel size.
 */
export function screencastFrameFits(
  meta: { deviceWidth: number; deviceHeight: number },
  jpeg: Uint8Array,
  viewport: { width: number; height: number },
): boolean {
  if (Math.abs(meta.deviceWidth - viewport.width) > 1 || Math.abs(meta.deviceHeight - viewport.height) > 1)
    return false;
  const image = jpegSize(jpeg);
  if (!image || image.height === 0) return true;
  return Math.abs(image.width - viewport.width) <= 1 && Math.abs(image.height - viewport.height) <= 1;
}

interface ViewerState {
  viewer: LiveViewer;
  /** Waiting for a keyframe: either new, or it fell behind. */
  needsKey: boolean;
  /** When each live frame (by sequence number) was sent to it, until it is acknowledged. */
  sent: Map<number, number>;
  /** The quickest send-to-screen time seen lately, and when. */
  base: number;
  baseAt: number;
  /** Smoothed send-to-screen time above the base. */
  queueMs: number;
}

export interface RelayOptions {
  requestKeyframe(): void;
  /** Someone is watching, or nobody is: start or stop the encoder. */
  onActive(active: boolean): void;
  /** The slowest viewer needs a cheaper stream (or can have a better one again). */
  onQuality(level: { bitrate: number; fps: number }): void;
  now?: () => number;
}

/**
 * Fans one encode out to every viewer of a space (browser.md section 3). It keeps the newest
 * keyframe and the frames since, so a new viewer sees a picture at once; it never re-encodes; and
 * it judges each viewer on its own socket, so one slow viewer costs the others nothing.
 */
export class LiveRelay {
  private readonly viewers = new Map<LiveViewer, ViewerState>();
  private group: LiveFrame[] = [];
  private seq = 0;
  private level = 0;
  private lastDrop = 0;
  private lastStep = 0;
  private droppedSinceTick = false;
  private lastKeyRequest = 0;
  /** Nobody watches, but the source has not stopped yet: its frames are still kept for the next viewer. */
  private lingering = false;
  private readonly now: () => number;

  constructor(private readonly options: RelayOptions) {
    this.now = options.now ?? Date.now;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  get quality(): { bitrate: number; fps: number } {
    return QUALITY_LEVELS[this.level] as { bitrate: number; fps: number };
  }

  add(viewer: LiveViewer): () => void {
    const state: ViewerState = {
      viewer,
      needsKey: true,
      sent: new Map(),
      base: Infinity,
      baseAt: 0,
      queueMs: 0,
    };
    this.viewers.set(viewer, state);
    this.lingering = false;
    if (this.viewers.size === 1) this.options.onActive(true);
    if (this.group.length > 0) {
      for (const f of this.group) viewer.sendFrame(f);
      state.needsKey = false;
    } else {
      // Never held back by the throttle: a viewer that arrives just after another (a reload, a second view) would
      // otherwise wait for the page to repaint by itself, which a page that isn't changing never does.
      this.lastKeyRequest = this.now();
      this.options.requestKeyframe();
    }
    return () => this.remove(viewer);
  }

  /**
   * The viewer says it has shown every frame up to `seq`. The time since that frame was sent, less the quickest
   * time lately, is how long it waited in a queue.
   */
  ack(viewer: LiveViewer, seq: number): void {
    const state = this.viewers.get(viewer);
    if (!state) return;
    const t = this.now();
    const sentAt = state.sent.get(seq);
    for (const key of state.sent.keys()) if (key <= seq) state.sent.delete(key);
    if (sentAt === undefined) return;
    const sample = Math.max(0, t - sentAt);
    if (sample < state.base || t - state.baseAt > BASE_WINDOW_MS) {
      state.base = sample;
      state.baseAt = t;
    }
    state.queueMs = state.queueMs * 0.7 + (sample - state.base) * 0.3;
  }

  /** The most the viewers' frames are queued, in milliseconds. */
  private queueing(): number {
    let worst = 0;
    for (const state of this.viewers.values()) worst = Math.max(worst, state.queueMs);
    return worst;
  }

  private remove(viewer: LiveViewer): void {
    if (!this.viewers.delete(viewer)) return;
    if (this.viewers.size === 0) {
      // The source lingers a moment after the last viewer (a reload, a move between the Browser page and a job's
      // view). Its picture is kept up to date meanwhile, so whoever comes back sees it at once.
      this.lingering = true;
      this.options.onActive(false);
    }
  }

  /** The source stopped: what it sent is no longer current, so nobody is shown it. */
  clear(): void {
    this.lingering = false;
    if (this.viewers.size === 0) this.group = [];
  }

  /** The picture is no longer valid (another tab, the browser restarted): the next keyframe starts afresh. */
  reset(): void {
    this.group = [];
    for (const s of this.viewers.values()) s.needsKey = true;
    if (this.viewers.size > 0) this.askForKeyframe();
  }

  publish(raw: RawFrame): void {
    if (this.viewers.size === 0 && !this.lingering) return;
    const frame: LiveFrame = { ...raw, seq: ++this.seq };
    if (frame.keyframe) this.group = [frame];
    else if (this.group.length > 0 && this.group.length < MAX_GROUP) this.group.push(frame);
    const limit = Math.max(32 * 1024, ((this.quality.bitrate * 1000) / 8) * (MAX_LAG_MS / 1000));
    for (const state of this.viewers.values()) {
      if (state.needsKey && !frame.keyframe) continue;
      if (state.viewer.buffered() > limit) {
        // Behind by more than the allowed lag: skip to the next keyframe rather than let delay build up.
        if (!state.needsKey) this.noteDrop();
        state.needsKey = true;
        state.sent.clear();
        state.queueMs = 0;
        this.askForKeyframe();
        continue;
      }
      state.needsKey = false;
      state.viewer.sendFrame(frame);
      state.sent.set(frame.seq, this.now());
      if (state.sent.size > MAX_TRACKED) {
        for (const key of state.sent.keys()) {
          state.sent.delete(key);
          break;
        }
      }
    }
  }

  private noteDrop(): void {
    this.droppedSinceTick = true;
    this.lastDrop = this.now();
  }

  private askForKeyframe(): void {
    const t = this.now();
    if (t - this.lastKeyRequest < 500) return;
    this.lastKeyRequest = t;
    this.options.requestKeyframe();
  }

  /** Called about once a second while someone watches: steps the encoder down after a drop, and up after quiet. */
  tick(): void {
    const t = this.now();
    if (this.queueing() > QUEUE_CONGESTED_MS) {
      // Frames are reaching the screen late though nothing was dropped: ease off, as for a drop.
      this.droppedSinceTick = true;
      this.lastDrop = t;
      for (const state of this.viewers.values()) state.queueMs = 0;
    }
    if (this.droppedSinceTick) {
      this.droppedSinceTick = false;
      if (this.level < QUALITY_LEVELS.length - 1) {
        this.level++;
        this.lastStep = t;
        this.options.onQuality(this.quality);
      }
      return;
    }
    if (
      this.level > 0 &&
      this.queueing() <= QUEUE_CLEAR_MS &&
      t - this.lastDrop >= STEP_UP_AFTER_MS &&
      t - this.lastStep >= STEP_UP_AFTER_MS
    ) {
      this.level--;
      this.lastStep = t;
      this.options.onQuality(this.quality);
    }
  }
}
