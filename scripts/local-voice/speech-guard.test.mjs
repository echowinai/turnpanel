import assert from "node:assert/strict";
import test from "node:test";
import { checkTokens, guarded, tonePeak, UnsafeSpeech } from "./speech-guard.mjs";

function tone(hz, length = 1920, amplitude = 8000) {
  const frame = Buffer.alloc(2 * length);
  for (let i = 0; i < length; i++)
    frame.writeInt16LE(Math.round(amplitude * Math.sin((2 * Math.PI * hz * i) / 24000)), 2 * i);
  return frame;
}

test("stuck predictions and short token cycles stop at the first unsafe prediction", () => {
  for (let period = 1; period <= 4; period++) {
    const pattern = Array.from({ length: period * (period === 1 ? 5 : 4) }, (_, i) => i % period);
    checkTokens(pattern.slice(1));
    checkTokens([...pattern.slice(1), 9]);
    assert.throws(() => checkTokens([9, ...pattern]), new UnsafeSpeech("token-loop"));
  }
});

test("reject malformed PCM, preserve quiet and short frames and exact partial-frame frequencies", () => {
  for (const frame of [null, Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(3842)]) {
    assert.throws(() => tonePeak(frame), /invalid/);
  }
  assert.equal(tonePeak(tone(1000, 479)), null);
  assert.equal(tonePeak(tone(1000, 1920, 200)), null);
  assert.equal(tonePeak(tone(400)), null);
  assert.equal(tonePeak(tone(1250, 1152)), 1250);
  assert.equal(tonePeak(tone(562.5)), 562.5);
});

test("persistent high and low tones never escape, short vowels and changing pitch drain in order", async () => {
  const quiet = Buffer.alloc(3840);
  for (const [hz, count] of [
    [562.5, 5],
    [1000, 3],
  ]) {
    const frames = Array(count).fill(tone(hz));
    const released = [];
    await assert.rejects(async () => {
      for await (const frame of guarded([quiet, ...frames, quiet])) released.push(frame);
    }, /tone/);
    assert.deepEqual(released, [quiet]);
    const safe = [...frames.slice(1), tone(1500), quiet, ...frames.slice(1)];
    assert.deepEqual(await Array.fromAsync(guarded(safe)), safe);
  }
});

test("abort and upstream errors discard candidate tones", async () => {
  const controller = new AbortController();
  function* source(cancel) {
    yield tone(1000);
    if (cancel) controller.abort();
    else throw new UnsafeSpeech("token-limit");
  }
  await assert.rejects(guarded(source(false)).next(), /token-limit/);
  assert.deepEqual(await Array.fromAsync(guarded(source(true), controller.signal)), []);
});
