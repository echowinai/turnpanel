import { describe, expect, it } from "vitest";
import { MAX_UTTERANCE_SECONDS, SpeechGate } from "./speech-gate.js";

const RATE = 16_000;
const vowel = (seconds: number, amplitude = 6000) =>
  Int16Array.from({ length: seconds * RATE }, (_, i) =>
    Math.round(
      amplitude * (0.7 + 0.3 * Math.sin(i * 0.002)) * (Math.sin(i * 0.075) + 0.3 * Math.sin(i * 0.15)),
    ),
  );
const hiss = (seconds: number, amplitude = 60) =>
  Int16Array.from({ length: seconds * RATE }, (_, i) => ((i * 7919) % (2 * amplitude)) - amplitude);
/** Feeds in the odd block sizes a browser sends. */
function feed(gate: SpeechGate, pcm: Int16Array): Int16Array[] {
  const out: Int16Array[] = [];
  for (let i = 0; i < pcm.length; i += 1365) {
    const u = gate.push(pcm.subarray(i, i + 1365));
    if (u) out.push(u);
  }
  return out;
}
const join = (...parts: Int16Array[]) => {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe("the speech gate", () => {
  it("returns one utterance once the person has been quiet, with a little room on both sides", () => {
    const [u, ...rest] = feed(new SpeechGate(), join(hiss(1), vowel(2), hiss(1.5)));
    expect(rest).toEqual([]);
    const seconds = (u?.length ?? 0) / RATE;
    expect(seconds).toBeGreaterThan(2.2);
    expect(seconds).toBeLessThan(2.8);
  });

  it("keeps a pause inside a sentence in the same utterance", () => {
    const out = feed(new SpeechGate(), join(hiss(0.5), vowel(1), hiss(0.5), vowel(1), hiss(1.5)));
    expect(out).toHaveLength(1);
    expect((out[0]?.length ?? 0) / RATE).toBeGreaterThan(2.5);
  });

  it("ignores room noise, clicks and the silence sent while a reply plays", () => {
    const gate = new SpeechGate();
    expect(feed(gate, join(hiss(2), vowel(0.1), hiss(2), new Int16Array(RATE * 2), hiss(1)))).toEqual([]);
    // Exact silence must not teach the gate that the room is silent enough for hiss to count as speech.
    expect(feed(gate, hiss(3, 250))).toEqual([]);
  });

  it("hears two requests as two utterances", () => {
    expect(feed(new SpeechGate(), join(vowel(1), hiss(1.5), vowel(1), hiss(1.5)))).toHaveLength(2);
  });

  it("cuts an utterance that never stops at the recogniser's limit", () => {
    const [u] = feed(new SpeechGate(), vowel(MAX_UTTERANCE_SECONDS + 3));
    expect((u?.length ?? 0) / RATE).toBeCloseTo(MAX_UTTERANCE_SECONDS, 0);
  });

  it("gives up what it has on flush, and nothing after a reset", () => {
    const gate = new SpeechGate();
    feed(gate, vowel(1));
    expect((gate.flush()?.length ?? 0) / RATE).toBeGreaterThan(0.9);
    feed(gate, vowel(1));
    gate.reset();
    expect(gate.flush()).toBeUndefined();
  });
});
