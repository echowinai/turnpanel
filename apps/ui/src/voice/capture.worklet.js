// Runs on the audio thread. Gathers the 128 sample blocks the browser delivers into chunks of about 20 ms and
// posts them to the page, which resamples, converts to 16 bit and frames them. Nothing else happens here.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(Math.max(128, Math.round(sampleRate * 0.02)));
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let at = 0;
    while (at < channel.length) {
      const take = Math.min(channel.length - at, this.chunk.length - this.filled);
      this.chunk.set(channel.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === this.chunk.length) {
        const out = this.chunk;
        this.chunk = new Float32Array(out.length);
        this.filled = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
