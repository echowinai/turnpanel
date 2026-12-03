import { z } from "zod";

/**
 * The live view's wire format on `browser:<spaceId>` (api.md section 4, browser.md section 3).
 * The server and the UI both import this, so the two cannot drift.
 *
 * Frames travel as binary WebSocket messages. Everything else (the tab list, who has control,
 * errors) is a JSON `event` on the same subscription.
 */

/** Byte 0 of every binary message. Bump it when the layout changes; viewers ignore versions they don't know. */
export const FRAME_VERSION = 1;
export const FRAME_KIND_VIDEO = 1;
const FIXED_HEADER = 21;

export type FrameCodec = "h264" | "jpeg";

export interface LiveFrame {
  /** Counts frames per space, from 1. A gap means frames were dropped for this viewer. */
  seq: number;
  keyframe: boolean;
  codec: FrameCodec;
  /** When the frame was captured, in milliseconds since the epoch on the machine that captured it. */
  captureTime: number;
  /** The page's size in its own pixels: the viewer's canvas is this size, and input coordinates are in it. */
  width: number;
  height: number;
  /** An H.264 access unit in Annex B form (start codes, with SPS and PPS ahead of every keyframe) or a JPEG. */
  payload: Uint8Array;
}

/**
 * ```text
 * offset size
 *  0     1   version (1)
 *  1     1   kind (1 = video frame)
 *  2     1   flags: bit 0 keyframe; bits 1-3 codec (0 = H.264 Annex B, 1 = JPEG)
 *  3     1   reserved, 0
 *  4     4   seq, uint32 big endian
 *  8     8   capture time in ms since the epoch, float64 big endian
 * 16     2   width, uint16 big endian
 * 18     2   height, uint16 big endian
 * 20     1   length N of the subscription id
 * 21     N   subscription id (UTF-8): the `id` the client gave in its `sub` frame
 * 21+N   ..  payload
 * ```
 */
export function encodeLiveFrame(sub: string, frame: LiveFrame): Uint8Array {
  const id = new TextEncoder().encode(sub);
  if (id.length > 255) throw new RangeError("A subscription id is at most 255 bytes.");
  const out = new Uint8Array(FIXED_HEADER + id.length + frame.payload.length);
  const view = new DataView(out.buffer);
  out[0] = FRAME_VERSION;
  out[1] = FRAME_KIND_VIDEO;
  out[2] = (frame.keyframe ? 1 : 0) | ((frame.codec === "jpeg" ? 1 : 0) << 1);
  view.setUint32(4, frame.seq >>> 0);
  view.setFloat64(8, frame.captureTime);
  view.setUint16(16, frame.width);
  view.setUint16(18, frame.height);
  out[20] = id.length;
  out.set(id, FIXED_HEADER);
  out.set(frame.payload, FIXED_HEADER + id.length);
  return out;
}

/** Reads the subscription id without decoding the rest, so a client can route a message to its subscription. */
export function liveFrameSub(data: Uint8Array): string | null {
  if (data.length < FIXED_HEADER || data[0] !== FRAME_VERSION) return null;
  const n = data[20] as number;
  if (data.length < FIXED_HEADER + n) return null;
  return new TextDecoder().decode(data.subarray(FIXED_HEADER, FIXED_HEADER + n));
}

/** Returns null for a message that isn't a video frame this version understands. */
export function decodeLiveFrame(data: Uint8Array): (LiveFrame & { sub: string }) | null {
  const sub = liveFrameSub(data);
  if (sub === null || data[1] !== FRAME_KIND_VIDEO) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const flags = data[2] as number;
  const codecBits = (flags >> 1) & 7;
  if (codecBits > 1) return null;
  const idLength = data[20] as number;
  return {
    sub,
    seq: view.getUint32(4),
    keyframe: (flags & 1) === 1,
    codec: codecBits === 1 ? "jpeg" : "h264",
    captureTime: view.getFloat64(8),
    width: view.getUint16(16),
    height: view.getUint16(18),
    payload: data.subarray(FIXED_HEADER + idLength),
  };
}

// JSON events on the topic ------------------------------------------------

export const browserTab = z.object({
  tabId: z.string(),
  url: z.string(),
  title: z.string(),
  active: z.boolean(),
  /** The job or run that owns the tab. */
  owner: z.string(),
  device: z.enum(["mobile", "desktop"]),
  /** The tab's page is still loading. */
  loading: z.boolean().optional(),
});

/**
 * Sent when a viewer subscribes and whenever something in it changes.
 * `video` says which codec to expect: the Super Space sends JPEG, a space VM sends H.264.
 */
export const browserProcessStatus = z.enum(["stopped", "starting", "running", "crashed", "unavailable"]);

export const browserLiveState = z.object({
  type: z.literal("state"),
  pictureVersion: z.number().int().nonnegative().optional(),
  status: browserProcessStatus,
  reason: z.string().optional(),
  tabs: z.array(browserTab),
  /** The tab the live view shows. */
  watching: z.string().nullable(),
  video: z.enum(["h264", "jpeg"]),
  /** The person who has control; the agent's tools answer `person_in_control` while this is set. */
  controller: z.object({ personId: z.string() }).nullable(),
  /** A job is waiting for a person to sign in or finish something. */
  handoff: z.object({ jobId: z.string(), reason: z.string(), site: z.string().optional() }).nullable(),
  /** Whether the viewer may take control (needs Act in the space). */
  canControl: z.boolean(),
  /** How many viewers are watching the space's browser, this one included. */
  viewers: z.number().int().min(0).optional(),
  /** The jobs or runs with a browser tool call in progress, for the "working" indicator. */
  acting: z.array(z.string()).optional(),
  dialog: z
    .object({
      kind: z.enum(["alert", "confirm", "prompt", "beforeunload"]),
      message: z.string(),
      defaultPrompt: z.string().optional(),
    })
    .nullable()
    .optional(),
  fileChooser: z.object({ multiple: z.boolean() }).nullable().optional(),
});
export type BrowserLiveState = z.infer<typeof browserLiveState>;

export const browserLiveEvent = z.discriminatedUnion("type", [
  browserLiveState,
  z.object({ type: z.literal("cursor"), cursor: z.string() }),
  z.object({ type: z.literal("notice"), code: z.string(), message: z.string() }),
]);
export type BrowserLiveEvent = z.infer<typeof browserLiveEvent>;

// Input, up the same subscription -------------------------------------------

const modifiers = z
  .number()
  .int()
  .min(0)
  .max(15)
  .default(0)
  .describe("CDP bit set: Alt 1, Control 2, Meta 4, Shift 8.");

/** Coordinates are in the page's own pixels (the frame's width and height), not the canvas's. */
export const browserInput = z.discriminatedUnion("type", [
  z.object({ type: z.literal("take") }),
  z.object({ type: z.literal("give_back") }),
  z.object({ type: z.literal("restart") }),
  z.object({
    type: z.literal("dialog"),
    accept: z.boolean(),
    promptText: z.string().max(100_000).optional(),
  }),
  z.object({ type: z.literal("files"), paths: z.array(z.string().min(1)).max(100) }),
  /** The person says the site won't let them sign in this way; the job's handoff ends with signin_unavailable. */
  z.object({ type: z.literal("signin_unavailable") }),
  z.object({ type: z.literal("keyframe") }),
  // The newest frame the viewer has put on its screen. The relay measures how long that took, which is
  // how it sees a path or a decoder that is falling behind (browser.md section 3).
  z.object({ type: z.literal("ack"), seq: z.number().int().nonnegative() }),
  /** Keeps the subscription, but removes this viewer from frame production and releases control. */
  z.object({ type: z.literal("pause"), paused: z.boolean() }),
  /** The viewer can't decode H.264 (no WebCodecs, as on a page not served over https): send it JPEG instead. */
  z.object({ type: z.literal("video"), codec: z.enum(["h264", "jpeg"]) }),
  z.object({ type: z.literal("watch"), tabId: z.string() }),
  z.object({
    type: z.literal("mouse"),
    action: z.enum(["move", "down", "up"]),
    x: z.number(),
    y: z.number(),
    button: z.enum(["none", "left", "middle", "right"]).default("left"),
    clickCount: z.number().int().min(0).max(3).default(1),
    modifiers,
  }),
  z.object({
    type: z.literal("wheel"),
    x: z.number(),
    y: z.number(),
    dx: z.number(),
    dy: z.number(),
    modifiers,
  }),
  z.object({
    type: z.literal("key"),
    action: z.enum(["down", "up"]),
    key: z.string().max(40),
    code: z.string().max(40).default(""),
    text: z.string().max(8).optional(),
    modifiers,
  }),
  z.object({ type: z.literal("paste"), text: z.string().max(100_000) }),
  /** Open an address in the watched tab (http and https only). */
  z.object({ type: z.literal("navigate"), url: z.string().min(1).max(2048) }),
  /** Back, forward or reload in the watched tab, or stop it loading. */
  z.object({ type: z.literal("history"), action: z.enum(["back", "forward", "reload", "stop"]) }),
  /** Open a tab owned by the person, watch it, and go to `url` when given (http and https only). */
  z.object({ type: z.literal("new_tab"), url: z.string().min(1).max(2048).optional() }),
  /** Close any tab. */
  z.object({ type: z.literal("close_tab"), tabId: z.string() }),
  /** Switch the watched tab between mobile emulation and the desktop viewport. */
  z.object({ type: z.literal("device"), device: z.enum(["mobile", "desktop"]) }),
  /** The controller's panel size, for a desktop-mode tab to follow (browser.md section 3). */
  z.object({
    type: z.literal("resize"),
    width: z.number().int().min(200).max(4096),
    height: z.number().int().min(200).max(4096),
  }),
]);
export type BrowserInput = z.infer<typeof browserInput>;

/** Tab identity kept in the space database while Chromium survives a server restart. */
export const browserSession = z.object({
  tabs: z.array(
    z.object({
      id: z.string(),
      targetId: z.string(),
      owner: z.string(),
      device: z.enum(["mobile", "desktop"]),
      viewport: z.object({ width: z.number(), height: z.number() }),
    }),
  ),
  watching: z.string().nullable(),
  current: z.array(z.tuple([z.string(), z.string()])),
  popupOpeners: z.array(z.tuple([z.string(), z.string()])),
  nextTab: z.number().int().positive(),
});
export type BrowserSession = z.infer<typeof browserSession>;
