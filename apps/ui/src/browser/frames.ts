import type { LiveFrame } from "@turnpanel/api/browser-live";

/**
 * Reading what the H.264 stream carries, in the browser. The wire format of a frame message is in
 * `@turnpanel/api/browser-live`; this file looks inside the payload (an Annex B access unit) for the
 * two things WebCodecs needs: whether it is a keyframe, and which codec string to configure with.
 */

const NAL_SLICE_IDR = 5;
const NAL_SPS = 7;

export interface AccessUnit {
  /** NAL unit types in order of appearance. */
  nalTypes: number[];
  keyframe: boolean;
  /** The first sequence parameter set, header byte included. */
  sps: Uint8Array | null;
}

/** Walks the start codes (00 00 01 or 00 00 00 01) of an Annex B access unit. */
export function parseAccessUnit(payload: Uint8Array): AccessUnit {
  const nalTypes: number[] = [];
  let sps: Uint8Array | null = null;
  let start = -1;
  let type = 0;
  const end = (to: number) => {
    if (start >= 0 && type === NAL_SPS && sps === null) {
      // Trailing zero bytes belong to the next start code, not to this NAL unit.
      let stop = to;
      while (stop > start && payload[stop - 1] === 0) stop--;
      sps = payload.subarray(start, stop);
    }
  };
  for (let i = 0; i + 3 < payload.length; i++) {
    if (payload[i] === 0 && payload[i + 1] === 0 && payload[i + 2] === 1) {
      end(i);
      start = i + 3;
      type = (payload[start] ?? 0) & 0x1f;
      nalTypes.push(type);
      i += 2;
    }
  }
  end(payload.length);
  return { nalTypes, keyframe: nalTypes.includes(NAL_SLICE_IDR), sps };
}

const hex = (n: number) => n.toString(16).padStart(2, "0");

/** `avc1.PPCCLL` from a sequence parameter set: profile, constraint flags and level, as WebCodecs wants them. */
export function codecFromSps(sps: Uint8Array): string | null {
  if (sps.length < 4) return null;
  return `avc1.${hex(sps[1] as number)}${hex(sps[2] as number)}${hex(sps[3] as number)}`;
}

// -- feeding a decoder ---------------------------------------------------------------

/** What this needs of a `VideoDecoder`, so a test can stand in for it. */
export interface DecoderLike {
  readonly decodeQueueSize: number;
  readonly state: "unconfigured" | "configured" | "closed";
  configure(config: { codec: string; optimizeForLatency?: boolean }): void;
  decode(chunk: unknown): void;
  reset(): void;
  close(): void;
}

export interface LiveDecoderOptions {
  /** Makes a decoder that calls `output` with each picture and `error` when it fails. */
  create(output: (picture: DecodedPicture) => void, error: (e: unknown) => void): DecoderLike;
  /** Makes a chunk for `decode`. */
  chunk(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }): unknown;
  /**
   * A decoded picture, with the size its frames said the page is (in the page's own pixels) and the sequence
   * number of the frame it came from, so the viewer can tell the server how far it has got.
   */
  onPicture(picture: DecodedPicture, size: { width: number; height: number }, seq: number): void;
  /** The decoder needs a keyframe to continue (frames were lost, or it was just opened). */
  needKeyframe(): void;
  now?: () => number;
}

export interface DecodedPicture {
  displayWidth: number;
  displayHeight: number;
  close(): void;
}

/** Decoding more than this many frames behind means the viewer cannot keep up; it waits for the next keyframe. */
const MAX_QUEUE = 8;
/**
 * The bound while catching up: the server sends a new viewer the newest keyframe and every frame since, at once
 * (browser.md section 3), up to four seconds of video. On a page that isn't changing these frames are tiny.
 */
const MAX_CATCH_UP_QUEUE = 240;
/** How far ahead of real time (milliseconds) frames must arrive to count as the catch-up, not as live video. */
const CATCH_UP_SLACK_MS = 100;

/**
 * Takes frames in the order they arrive and decides what can be decoded: nothing until a keyframe, nothing across
 * a gap in the sequence, nothing while the decoder is hopelessly behind. Asks for a keyframe whenever it has to wait.
 */
export class LiveDecoder {
  private decoder: DecoderLike | null = null;
  private codec = "";
  private lastSeq = 0;
  private waiting = true;
  private closed = false;
  /** The newest keyframe's capture time, and when it arrived here. */
  private keyCapture = 0;
  private keyArrival = 0;
  /** The size the frames being decoded carry: that of the keyframe they follow. */
  private size = { width: 0, height: 0 };
  /**
   * The sequence numbers of the frames given to the decoder that have not come out yet. A decoder with no
   * B-frames outputs in the order it is given them, so each picture is the oldest of these.
   */
  private inDecoder: number[] = [];
  private readonly now: () => number;

  constructor(private readonly options: LiveDecoderOptions) {
    this.now = options.now ?? (() => performance.now());
  }

  /**
   * Frames captured further apart than they arrived are the catch-up a new viewer is sent, not a decoder falling
   * behind live video: their queue is expected and must not cost the picture (resetting would drop the keyframe).
   */
  private catchingUp(frame: LiveFrame): boolean {
    return frame.captureTime - this.keyCapture > this.now() - this.keyArrival + CATCH_UP_SLACK_MS;
  }

  push(frame: LiveFrame): void {
    if (this.closed || frame.codec !== "h264") return;
    const gap = this.lastSeq !== 0 && frame.seq !== this.lastSeq + 1;
    this.lastSeq = frame.seq;
    if (gap) this.wait();
    if (!frame.keyframe) {
      // A frame of another size belongs to another stream (the encoder started again at a new viewport): it can
      // only be decoded after that stream's keyframe.
      const otherSize = frame.width !== this.size.width || frame.height !== this.size.height;
      if (this.waiting || otherSize || !this.decoder || this.decoder.state !== "configured") {
        this.wait();
        return;
      }
      if (this.decoder.decodeQueueSize > (this.catchingUp(frame) ? MAX_CATCH_UP_QUEUE : MAX_QUEUE)) {
        this.wait();
        return;
      }
      this.decode(frame, "delta");
      return;
    }
    const unit = parseAccessUnit(frame.payload);
    const codec = unit.sps ? codecFromSps(unit.sps) : null;
    if (!codec) {
      this.wait();
      return;
    }
    const resized = frame.width !== this.size.width || frame.height !== this.size.height;
    if (!this.decoder || this.decoder.state === "closed") this.open(codec);
    else if (this.decoder.state === "unconfigured" || codec !== this.codec || resized) {
      // A new size starts afresh: nothing decoded at the old size is shown after it.
      if (resized && this.decoder.state === "configured") {
        this.decoder.reset();
        this.inDecoder = [];
      }
      this.configure(this.decoder, codec);
    }
    this.size = { width: frame.width, height: frame.height };
    this.waiting = false;
    this.keyCapture = frame.captureTime;
    this.keyArrival = this.now();
    this.decode(frame, "key");
  }

  close(): void {
    this.closed = true;
    this.decoder?.close();
    this.decoder = null;
  }

  private wait(): void {
    if (!this.waiting) {
      this.waiting = true;
      this.decoder?.reset();
      this.inDecoder = [];
      this.codec = "";
    }
    this.options.needKeyframe();
  }

  private configure(decoder: DecoderLike, codec: string): void {
    decoder.configure({ codec, optimizeForLatency: true });
    this.codec = codec;
  }

  private open(codec: string): void {
    this.decoder = this.options.create(
      (picture) => this.options.onPicture(picture, this.size, this.inDecoder.shift() ?? 0),
      () => {
        // A decoder that errors is closed for good: the next keyframe opens a fresh one.
        this.decoder = null;
        this.inDecoder = [];
        this.codec = "";
        this.waiting = true;
        this.options.needKeyframe();
      },
    );
    this.configure(this.decoder, codec);
  }

  private decode(frame: LiveFrame, type: "key" | "delta"): void {
    // Microseconds, integral, as EncodedVideoChunk wants.
    const timestamp = Math.round(frame.captureTime * 1000);
    // Before the decoder has it: one that outputs at once would otherwise hand back a picture with no frame to credit.
    this.inDecoder.push(frame.seq);
    try {
      this.decoder?.decode(this.options.chunk({ type, timestamp, data: frame.payload }));
    } catch {
      this.inDecoder = [];
      this.waiting = true;
      this.options.needKeyframe();
    }
  }
}

/**
 * The canvas size for a picture: the page's own size, as its frame says, so the canvas is in the page's pixels
 * (input is sent in them, browser.md section 3) whatever size the image came in. A frame without a size (0) falls
 * back to the image's.
 */
export function canvasSizeFor(
  frame: { width: number; height: number },
  image: { width: number; height: number },
): { width: number; height: number } {
  return frame.width > 0 && frame.height > 0
    ? { width: frame.width, height: frame.height }
    : { width: image.width, height: image.height };
}

/** The two WebCodecs pieces the view needs. Tests pass their own. */
export interface Codecs {
  createDecoder(output: (picture: DecodedPicture) => void, error: (e: unknown) => void): DecoderLike;
  chunk(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }): unknown;
}

export function webCodecs(): Codecs | null {
  if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return null;
  return {
    createDecoder: (output, error) =>
      new VideoDecoder({
        output: (f) => output(f as unknown as DecodedPicture),
        error,
      }) as unknown as DecoderLike,
    chunk: (init) => new EncodedVideoChunk(init),
  };
}
