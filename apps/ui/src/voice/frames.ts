import {
  decodeVoiceFrame,
  encodeVoiceFrame,
  VOICE_UP_SAMPLE_RATE,
  type VoiceFrame,
} from "@turnpanel/api/voice-live";
import { FrameCutter, floatToInt16, StreamResampler } from "./pcm";

/**
 * The client half of the voice wire format (api.md section 4). `MicEncoder` turns raw microphone blocks into
 * ready-to-send binary frames; `speechFor` picks a session's own speech frames out of the socket's binary
 * messages. The format itself lives in `@turnpanel/api/voice-live`, shared with the server.
 */
export class MicEncoder {
  private readonly resampler: StreamResampler;
  private readonly cutter = new FrameCutter();
  private seq = 0;

  constructor(
    private readonly sub: string,
    contextRate: number,
  ) {
    this.resampler = new StreamResampler(contextRate, VOICE_UP_SAMPLE_RATE);
  }

  /** One block from the audio worklet (any length, at the context's rate). Returns the frames to send. */
  encode(block: Float32Array): Uint8Array[] {
    const pcm = floatToInt16(this.resampler.process(block));
    return this.cutter
      .push(pcm)
      .map((samples) =>
        encodeVoiceFrame({ sub: this.sub, seq: ++this.seq, sampleRate: VOICE_UP_SAMPLE_RATE, pcm: samples }),
      );
  }
}

/** The frame, when the message is a speech frame for this subscription. */
export function speechFor(sub: string, data: Uint8Array): VoiceFrame | undefined {
  const frame = decodeVoiceFrame(data);
  return frame && frame.sub === sub ? frame : undefined;
}
