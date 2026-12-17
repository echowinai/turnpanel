import { z } from "zod";

/**
 * The wire format of `voice:<sessionId>` (api.md section 4, voice.md section 3). The server and the UI both
 * import this, so the two cannot drift.
 *
 * Audio travels as binary WebSocket messages in both directions, one frame per message. Everything else
 * (state, transcripts, errors) is a JSON `event` on the same subscription, and what the client says besides
 * audio (barge in, mute, commit) goes up as JSON `input`.
 */

/** Byte 0 of every binary message. Bump it when the layout changes; receivers ignore versions they don't know. */
export const VOICE_FRAME_VERSION = 1;
export const VOICE_FRAME_KIND_AUDIO = 2;
/** Sample format code in byte 2. Only 0 (16 bit signed little endian PCM, mono) exists today. */
export const VOICE_CODEC_PCM16 = 0;
/** What the microphone sends up, whatever engine listens. */
export const VOICE_UP_SAMPLE_RATE = 16_000;
/** What the server sends down: speech from every engine is brought to this rate. */
export const VOICE_DOWN_SAMPLE_RATE = 24_000;

const FIXED_HEADER = 12;

export interface VoiceFrame {
  /** The subscription id the client gave in its `sub` frame. */
  sub: string;
  /** Counts frames per direction and subscription, from 1. A gap means audio was dropped. */
  seq: number;
  sampleRate: number;
  /** Mono samples. */
  pcm: Int16Array;
}

/**
 * ```text
 * offset size
 *  0     1   version (1)
 *  1     1   kind (2 = audio)
 *  2     1   codec (0 = PCM16 little endian)
 *  3     1   length N of the subscription id
 *  4     4   seq, uint32 big endian
 *  8     4   sample rate in Hz, uint32 big endian
 * 12     N   subscription id (UTF-8)
 * 12+N   ..  samples, 2 bytes each, little endian
 * ```
 */
export function encodeVoiceFrame(frame: VoiceFrame): Uint8Array {
  const id = new TextEncoder().encode(frame.sub);
  if (id.length > 255) throw new RangeError("A subscription id is at most 255 bytes.");
  const out = new Uint8Array(FIXED_HEADER + id.length + frame.pcm.length * 2);
  const view = new DataView(out.buffer);
  out[0] = VOICE_FRAME_VERSION;
  out[1] = VOICE_FRAME_KIND_AUDIO;
  out[2] = VOICE_CODEC_PCM16;
  out[3] = id.length;
  view.setUint32(4, frame.seq >>> 0);
  view.setUint32(8, frame.sampleRate >>> 0);
  out.set(id, FIXED_HEADER);
  // Written sample by sample so the result is little endian on any host.
  const body = FIXED_HEADER + id.length;
  for (let i = 0; i < frame.pcm.length; i++) view.setInt16(body + i * 2, frame.pcm[i] ?? 0, true);
  return out;
}

/** Undefined for anything that is not a version 1 audio frame, so a newer peer cannot crash an older one. */
export function decodeVoiceFrame(data: Uint8Array): VoiceFrame | undefined {
  if (data.length < FIXED_HEADER) return undefined;
  if (
    data[0] !== VOICE_FRAME_VERSION ||
    data[1] !== VOICE_FRAME_KIND_AUDIO ||
    data[2] !== VOICE_CODEC_PCM16
  ) {
    return undefined;
  }
  const idLength = data[3] ?? 0;
  const body = FIXED_HEADER + idLength;
  if (data.length < body || (data.length - body) % 2 !== 0) return undefined;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const pcm = new Int16Array((data.length - body) / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(body + i * 2, true);
  return {
    sub: new TextDecoder().decode(data.subarray(FIXED_HEADER, body)),
    seq: view.getUint32(4),
    sampleRate: view.getUint32(8),
    pcm,
  };
}

/**
 * What a producer publishes on the hub for speech going down. The stream connection turns it into a binary
 * frame for each subscriber, because only the connection knows the subscription id.
 */
export interface VoiceAudioOut {
  voiceAudio: true;
  seq: number;
  sampleRate: number;
  pcm: Int16Array;
}

export function isVoiceAudioOut(event: unknown): event is VoiceAudioOut {
  return (
    typeof event === "object" && event !== null && (event as { voiceAudio?: unknown }).voiceAudio === true
  );
}

export const VOICE_MODES = ["agent"] as const;
export const voiceMode = z.enum(VOICE_MODES);
export type VoiceMode = z.infer<typeof voiceMode>;

export const VOICE_STATES = ["starting", "listening", "thinking", "speaking", "ended"] as const;
export const voiceState = z.enum(VOICE_STATES);
export type VoiceState = z.infer<typeof voiceState>;

/** JSON events on `voice:<sessionId>`. */
export const voiceEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), state: voiceState }),
  /** What the person said (`user`) or what is being said back (`assistant`). A partial is replaced by the next one. */
  z.object({
    type: z.literal("transcript"),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    final: z.boolean(),
  }),
  /** Drop every queued audio frame now: the person talked over the reply. */
  z.object({ type: z.literal("flush") }),
  z.object({ type: z.literal("error"), code: z.string(), message: z.string() }),
  z.object({
    type: z.literal("ended"),
    reason: z.enum(["stopped", "idle", "error", "disconnected", "replaced"]),
  }),
]);
export type VoiceEvent = z.infer<typeof voiceEvent>;

/** JSON `input` on `voice:<sessionId>`. */
export const voiceInput = z.discriminatedUnion("type", [
  /** The client stopped playing the reply because the person spoke. */
  z.object({ type: z.literal("barge_in") }),
  z.object({ type: z.literal("mute"), muted: z.boolean() }),
  /** End the current utterance now (dictation: the person pressed stop). */
  z.object({ type: z.literal("commit") }),
  z.object({
    type: z.literal("local_speak"),
    text: z.string().trim().min(1).max(240),
    voice: z.enum(["female", "male"]),
  }),
]);
export type VoiceInput = z.infer<typeof voiceInput>;
