import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalize, take, tokenizer } from "./soprano-text.mjs";
import { checkTokens, guarded, UnsafeSpeech } from "./speech-guard.mjs";

export { UnsafeSpeech };

const TOKEN = 2048;
const FIELD = 4;
const FRAME = 1920;

// firwin(95, 0.24) * 3. Evaluate only the nonzero taps for each output
// sample of the 3:4 rational resampler. Keep the delay line across prompts.
const taps = Float64Array.from({ length: 95 }, (_, i) => {
  const t = Math.PI * (i - 47);
  return (t ? Math.sin(0.24 * t) / t : 0.24) * (0.54 - 0.46 * Math.cos((Math.PI * i) / 47));
});
const scale = 3 / taps.reduce((a, b) => a + b);
export async function* pcm(samples) {
  const history = new Float64Array(32);
  let index = 0;
  let phase = 0;
  let frame = Buffer.alloc(FRAME * 2);
  let used = 0;
  for await (const block of samples) {
    if (!block.every(Number.isFinite)) throw new UnsafeSpeech("invalid");
    for (const value of block) {
      history[index] = value;
      if (phase < 3) {
        let sum = 0;
        for (let i = phase, j = index; i < taps.length; i += 3, j--) sum += taps[i] * history[j & 31];
        frame.writeInt16LE(Math.trunc(Math.max(-1, Math.min(1, sum * scale)) * 32767), used);
        used += 2;
        if (used === frame.length) {
          yield frame;
          frame = Buffer.alloc(FRAME * 2);
          used = 0;
        }
      }
      index = (index + 1) & 31;
      phase = (phase + 1) & 3;
    }
  }
  if (used) yield frame.subarray(0, used);
}

const cancelledLine = Symbol("cancelled line");

async function* prompts(input, signal) {
  const parts = typeof input === "string" ? [{ text: input }] : input;
  const iterator = parts[Symbol.asyncIterator]?.() ?? parts[Symbol.iterator]();
  let text = "";
  let more = true;
  let done = false;
  try {
    while (!signal?.aborted) {
      if (more) {
        // A worker queue may expose tryRead() to drain already buffered
        // appends without delaying the first sentence for a future append.
        let part;
        if (take(text, false)[0]) {
          part = parts.tryRead?.();
        } else {
          const result = await nextPart(iterator, signal);
          if (signal?.aborted) return;
          done = result.done;
          if (done) more = false;
          else part = result.value;
        }
        if (part === null) throw cancelledLine;
        if (part !== undefined) {
          text = `${text} ${part.text.trim()}`.trim();
          more = !!part.more;
          if (more && text.length < 240) continue;
        }
      }
      const [piece, rest] = take(text, !more || text.length >= 240);
      if (!piece) return;
      text = rest;
      const normalized = normalize(piece);
      if (normalized) yield normalized;
    }
  } finally {
    // An async generator's return can itself wait on an outstanding read.
    if (!done) Promise.resolve(iterator.return?.()).catch(() => {});
  }
}

async function nextPart(iterator, signal) {
  if (!signal) return iterator.next();
  let abort;
  const cancelled = new Promise((resolve) => {
    abort = () => resolve({ done: true });
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([iterator.next(), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function argmax(logits) {
  const width = logits.dims.at(-1);
  const scores = logits.data.subarray(-width);
  let best = 0;
  for (let i = 0; i < width; i++) {
    if (!Number.isFinite(scores[i])) throw new UnsafeSpeech("invalid");
    if (scores[i] > scores[best]) best = i;
  }
  return best;
}

async function* states({ model, Tensor, bpe }, text, signal) {
  const prompt = bpe.encode(text);
  const keys = model.inputNames.slice(3);
  const present = model.outputNames.slice(1, -1);
  const empty = new Tensor("float32", new Float32Array(0), [1, 1, 0, 128]);
  let cache = keys.map(() => empty);
  let ids = BigInt64Array.from(prompt, BigInt);
  const mask = new BigInt64Array(500).fill(1n);
  const positions = BigInt64Array.from(mask, (_, i) => BigInt(i));
  const row = (data) => new Tensor("int64", data, [1, data.length]);
  let offset = 0;
  const tokens = [];
  const limit = Math.min(500 - prompt.length, 40 + 3 * text.length);
  for (let step = 0; step < limit; step++) {
    if (signal?.aborted) return;
    const end = offset + ids.length;
    const feeds = {
      input_ids: row(ids),
      attention_mask: row(mask.subarray(0, end)),
      position_ids: row(positions.subarray(offset, end)),
    };
    keys.forEach((key, i) => {
      feeds[key] = cache[i];
    });
    const result = await model.run(feeds);
    if (signal?.aborted) return;
    cache = present.map((name) => result[name]);
    const token = argmax(result.logits);
    if (token !== bpe.stop) {
      tokens.push(token);
      checkTokens(tokens);
    }
    const hidden = result.last_hidden_state;
    yield hidden.data.slice(-hidden.dims.at(-1));
    if (token === bpe.stop) return;
    offset = end;
    ids = BigInt64Array.of(BigInt(token));
  }
  throw new UnsafeSpeech("token-limit");
}

async function decode({ decoder, Tensor }, window) {
  const width = window[0].length;
  const data = new Float32Array(width * window.length);
  for (let i = 0; i < width; i++) {
    for (let j = 0; j < window.length; j++) data[i * window.length + j] = window[j][i];
  }
  const hidden = new Tensor("float32", data, [1, width, window.length]);
  const { audio } = await decoder.run({ hidden_states: hidden });
  return audio.data;
}

async function* samples(engine, input, signal) {
  let spoke = false;
  for await (const text of prompts(input, signal)) {
    const window = [];
    let left = 0;
    // Inspect 16 predictions before releasing anything. Keep four tokens
    // on each side and one pending prediction for the decoder boundary.
    for await (const state of states(engine, text, signal)) {
      window.push(state);
      const ready = window.length - 1 - FIELD;
      if (ready - left < (left ? 12 : 11)) continue;
      const audio = await decode(engine, window);
      if (signal?.aborted) return;
      yield audio.subarray(left * TOKEN, ready * TOKEN);
      spoke = true;
      window.splice(0, ready - FIELD);
      left = FIELD;
    }
    if (signal?.aborted) return;
    if (window.length - 1 > left) {
      const audio = await decode(engine, window);
      if (signal?.aborted) return;
      yield audio.subarray(left * TOKEN);
      spoke = true;
    }
  }
  if (spoke && !signal?.aborted) yield new Float32Array(64);
}

export default async function createSoprano({ weights, threads = 4 }) {
  process.env.ORT_DISABLE_TELEMETRY = "1";
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const bpe = tokenizer(JSON.parse(await readFile(join(weights, "soprano/tokenizer.json"), "utf8")));
  const options = {
    executionProviders: ["cpu"],
    intraOpNumThreads: Math.max(1, Math.min(4, Math.trunc(threads) || 1)),
    interOpNumThreads: 1,
    extra: { "session.intra_op.allow_spinning": "0", "session.inter_op.allow_spinning": "0" },
  };
  const load = (name) => InferenceSession.create(join(weights, "onnx", name), options);
  const model = await load("soprano_backbone_kv.onnx");
  let decoder;
  try {
    decoder = await load("soprano_decoder.onnx");
  } catch (error) {
    await model.release();
    throw error;
  }
  const engine = { model, decoder, Tensor, bpe };
  return {
    async *render(input, { signal } = {}) {
      try {
        yield* guarded(pcm(samples(engine, input, signal)), signal);
      } catch (error) {
        if (error !== cancelledLine && !signal?.aborted) throw error;
      }
    },
    async close() {
      await Promise.all([model.release(), decoder.release()]);
    },
  };
}
