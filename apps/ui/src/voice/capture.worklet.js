// Runs on the audio thread. Gathers the 128 sample blocks the browser delivers into chunks of about 20 ms and
// posts them to the page, which resamples, converts to 16 bit and frames them. Nothing else happens here.
class VoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.chunk = new Float32Array(Math.max(128, Math.round(sampleRate * 0.02)));
    this.reference = options.processorOptions?.reference ? new Float32Array(this.chunk.length) : null;
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    const render = inputs[1]?.[0];
    let at = 0;
    while (at < channel.length) {
      const take = Math.min(channel.length - at, this.chunk.length - this.filled);
      this.chunk.set(channel.subarray(at, at + take), this.filled);
      if (this.reference && render) this.reference.set(render.subarray(at, at + take), this.filled);
      this.filled += take;
      at += take;
      if (this.filled === this.chunk.length) {
        const out = this.chunk;
        this.chunk = new Float32Array(out.length);
        this.filled = 0;
        if (this.reference) {
          const reference = this.reference;
          this.reference = new Float32Array(out.length);
          // A block can span render quanta and arrive on the page long after capture.
          const start = (currentFrame + at - out.length) / sampleRate;
          this.port.postMessage([out, reference, start], [out.buffer, reference.buffer]);
        } else this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}

registerProcessor("voice-capture", VoiceCapture);
