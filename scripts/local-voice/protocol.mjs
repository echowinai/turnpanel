// One serial inference queue. The pipe reader stays live while a line waits for words.
import { once } from "node:events";
import { createInterface } from "node:readline";

const started = performance.now();
function usage() {
  const { userCPUTime, systemCPUTime, maxRSS } = process.resourceUsage();
  return {
    ageMs: Math.round(performance.now() - started),
    cpuMs: Math.round((userCPUTime + systemCPUTime) / 1000),
    peakRssKiB: maxRSS,
  };
}

class Parts {
  queue = [];
  controller = new AbortController();
  push(part) {
    this.queue.push(part);
    this.wake?.();
  }
  tryRead() {
    return this.queue.shift();
  }
  async *[Symbol.asyncIterator]() {
    while (!this.controller.signal.aborted) {
      if (!this.queue.length)
        await new Promise((resolve) => {
          this.wake = resolve;
        });
      this.wake = undefined;
      const part = this.tryRead();
      if (!part) {
        yield null;
        return;
      }
      yield part;
      if (!part.more) return;
    }
  }
  cancel() {
    this.controller.abort();
    this.wake?.();
  }
}

function decode(pcm) {
  if (typeof pcm !== "string" || pcm.length > 1600000) throw new Error();
  const bytes = Buffer.from(pcm, "base64");
  if (bytes.length % 2 || bytes.toString("base64") !== pcm) throw new Error();
  const samples = new Float32Array(bytes.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;
  return samples;
}

export async function serve({ asr, detector, tts, UnsafeSpeech }, stdin, stdout) {
  const pending = new Map();
  const input = createInterface({ input: stdin, crlfDelay: Infinity });
  async function run(request, parts) {
    const { id, debug } = request;
    const { signal } = parts.controller;
    async function send(fields) {
      if (!stdout.write(`${JSON.stringify({ id, ...fields })}\n`)) await once(stdout, "drain");
    }
    if (debug) await send({ stats: usage() });
    if ("pcm" in request) {
      const samples = decode(request.pcm);
      const speech = !signal.aborted && (await detector.accepts(samples, signal));
      const text = speech && !signal.aborted ? await asr.transcribe(samples, signal) : "";
      await send({ done: true, text: signal.aborted ? "" : text, speech: speech && !signal.aborted });
    } else {
      try {
        for await (const frame of tts.render(parts, { signal })) {
          if (signal.aborted) break;
          if (!Buffer.isBuffer(frame) || !frame.length || frame.length % 2 || frame.length > 3840)
            throw new UnsafeSpeech("invalid");
          await send({
            audio: frame.toString("base64"),
            sampleRate: 24000,
            format: "s16le-mono",
            emittedAt: Date.now(),
          });
        }
      } catch (error) {
        if (!(error instanceof UnsafeSpeech)) throw error;
        if (!signal.aborted)
          await send({
            drop: ["tone", "token-loop", "token-limit", "invalid"].includes(error.message)
              ? error.message
              : "invalid",
          });
      }
      await send({ done: true, ...(debug ? usage() : {}) });
    }
    pending.delete(id);
  }
  let tail = Promise.resolve();
  let failure;
  for await (const raw of input) {
    const request = JSON.parse(raw);
    if ("cancel" in request) pending.get(request.cancel)?.cancel();
    else if ("append" in request) pending.get(request.append)?.push(request);
    else {
      if (!Number.isSafeInteger(request.id) || pending.has(request.id) || pending.size >= 64)
        throw new Error();
      const parts = new Parts();
      pending.set(request.id, parts);
      parts.push(request);
      tail = tail
        .then(() => {
          if (!failure) return run(request, parts);
        })
        .catch((error) => {
          failure = error;
          input.close();
        });
    }
  }
  for (const parts of pending.values()) parts.push(null);
  await tail;
  if (failure) throw failure;
}
