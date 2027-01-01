import assert from "node:assert/strict";
import test from "node:test";
import * as native from "transcribe-cpp";
import { createParakeet } from "./parakeet.mjs";
import { accepts, stationaryTone } from "./speech-detector.mjs";

test("pinned native runtime loads without fallback", async () => {
  assert.equal(native.version().version.replace(/^v/, ""), "0.6.0");
  const backend = process.platform === "darwin" ? "metal" : "cpu";
  assert.equal(await native.backendAvailableAsync(backend), true);
});
test("exact device, variant, sample rate, warmup and incomplete results", async () => {
  for (const [platform, backend] of [
    ["linux", "cpu"],
    ["darwin", "metal"],
  ]) {
    const session = {
      run: async (pcm) => {
        assert.deepEqual(pcm, new Float32Array(16000));
        return {};
      },
      dispose() {},
    };
    const model = {
      device: { kind: backend },
      arch: "parakeet",
      variant: "tdt-0.6b-v2",
      capabilities: { nativeSampleRate: 16000 },
      createSession({ nThreads }) {
        assert.equal(nThreads, 4);
        return session;
      },
      dispose() {},
    };
    const binding = {
      ...native,
      TranscribeModel: {
        load: async (path, options) => {
          assert.equal(path, "weights/parakeet-tdt-0.6b-v2-Q8_0.gguf");
          assert.deepEqual(options, { backend });
          return model;
        },
      },
    };
    const load = () => createParakeet({ weights: "weights", threads: 4 }, binding, platform);
    const asr = await load();
    const run = () => asr.transcribe(new Float32Array(10), new AbortController().signal);
    session.run = async () => ({ text: " Go, go! " });
    assert.equal(await run(), "Go, go!");
    for (const ErrorType of [native.Aborted, native.OutputTruncated, native.OutputRepetition]) {
      session.run = async () => {
        throw Object.assign(new ErrorType("incomplete"), { partialResult: { text: "Go" } });
      };
      assert.equal(await run(), "");
    }
    session.run = async () => {
      throw Error("failed");
    };
    await assert.rejects(run, /failed/);
    await assert.rejects(load, /failed/);
    for (const change of [
      { device: { kind: "vulkan" } },
      { arch: "other" },
      { variant: "other" },
      { capabilities: { nativeSampleRate: 8000 } },
    ]) {
      const original = { ...model };
      Object.assign(model, change);
      await assert.rejects(load, /Unexpected/);
      Object.assign(model, original);
    }
  }
});

test("reject changing hum, reset Silero state and preserve the original waveform", async () => {
  const tone = Float32Array.from(
    { length: 8000 },
    (_, i) => Math.sin((i * Math.PI) / 40) * (i % 640 < 320 ? 0.1 : 0.4),
  );
  assert.equal(stationaryTone(tone), true);
  const samples = Float32Array.from(tone, (_, i) => Math.sin(0.0002 * i * i) * 0.01);
  const original = samples.slice();
  const signal = new AbortController().signal;
  let count = 0;
  const model = {
    async run({ input, state, sr }) {
      assert.equal(sr.data[0], 16000n);
      assert.equal(input.data.length, 576);
      assert.equal(state.data[0], count);
      if (!count) assert.ok(input.data.slice(0, 64).every((v) => !v));
      assert.ok(Math.max(...input.data) > 0.2);
      state.data[0] = ++count;
      return { stateN: state, output: { data: [count === 3 ? 0.49 : 0.5] } };
    },
  };
  for (const input of [tone, samples.slice(0, 3199), samples.map((x) => x * 0.1)])
    assert.equal(await accepts(model, input, signal), false);
  assert.equal(count, 0);
  for (let i = 0; i < 2; i++) {
    count = 0;
    assert.equal(await accepts(model, samples, signal), true);
    assert.equal(count, 6);
  }
  assert.deepEqual(samples, original);
});
