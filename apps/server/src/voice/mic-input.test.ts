import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LocalEngine } from "./local-engine.js";
import { SpeechGate } from "./speech-gate.js";

const silence = new Int16Array(16000);
function noise(length: number) {
  let state = 73;
  return Int16Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return ((state >>> 16) - 32768) / 4;
  });
}

// A quiet rising vowel with harmonics followed by a short unvoiced consonant.
function briefWord() {
  const samples = noise(3200);
  for (let i = 0; i < samples.length; i++) {
    const phase = 0.061 * i + 0.000002 * i * i;
    samples[i] =
      i < 2240 ? (280 + i / 5) * (Math.sin(phase) + 0.35 * Math.sin(2 * phase)) : (samples[i] ?? 0) / 12;
  }
  return samples;
}

it("keeps the first quiet samples and confirms during speech even in uneven packets", () => {
  const start = vi.fn();
  const gate = new SpeechGate(start);
  const word = briefWord();
  gate.push(word.slice(0, 157));
  gate.push(word.slice(157));
  expect(start).toHaveBeenCalledOnce();
  expect(gate.push(silence)?.slice(0, word.length)).toEqual(word);
  expect(gate.active).toBe(false);
});

it("keeps a soft pitched onset after a long quiet interval", () => {
  const gate = new SpeechGate();
  for (let i = 0; i < 120; i++) gate.push(silence);
  const word = briefWord().map((v) => v * 0.4);
  gate.push(word);
  expect(gate.inSpeech).toBe(true);
  expect(gate.push(silence)).toBeDefined();
});

it("accepts a quiet answer directly after the input settles", () => {
  const gate = new SpeechGate();
  gate.push(noise(24000));
  expect(gate.inSpeech).toBe(false);
  gate.push(briefWord());
  expect(gate.inSpeech).toBe(true);
  expect(gate.push(silence)).toBeDefined();
});

it("never cancels, recognizes or dispatches startup noise, including after reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mic-input-"));
  const worker = join(dir, "worker");
  // Any PCM at all would produce a plausible prompt. No sound device or model.
  const engine = new LocalEngine(worker);
  const speechStarted = vi.fn();
  const heard = vi.fn(async () => "turn" as const);
  const transcript = vi.fn();
  const state = vi.fn();
  const open = () =>
    engine.open(
      { mode: "agent", personId: "sam", spaceId: "garden", language: "en" },
      {
        speechStarted,
        heard,
        delegate: vi.fn(),
        sink: { state, transcript, audio: vi.fn(), flush: vi.fn(), error: vi.fn(), ended: vi.fn() },
      },
    );
  try {
    await writeFile(
      worker,
      `#!/bin/sh
while read -r line; do
  case "$line" in
    *'"pcm"'*) echo '{"id":1,"done":true,"text":"yes"}' ;;
  esac
done
`,
      { mode: 0o700 },
    );
    for (let pass = 0; pass < 2; pass++) {
      const session = await open();
      for (const input of [
        silence,
        new Int16Array(9000).fill(5000),
        noise(9600),
        noise(2600),
        Int16Array.from(
          { length: 6700 },
          (_, i) => 5000 * Math.sin((i * Math.PI) / 40) * Math.exp(-i / 1675),
        ),
        Int16Array.from({ length: 16000 }, (_, i) => 5000 * Math.sin((i * Math.PI) / 40)),
        Int16Array.of(32767, -32768),
      ]) {
        session.pushAudio(input);
        session.pushAudio(silence);
        session.commit();
      }
      expect(speechStarted).not.toHaveBeenCalled();
      expect(state).not.toHaveBeenCalled();
      expect(transcript).not.toHaveBeenCalled();
      expect(heard).not.toHaveBeenCalled();
      session.pushAudio(briefWord().slice(0, 1751));
      if (!pass) {
        await session.close();
        session.commit();
        continue;
      }
      session.setMuted(true);
      session.setMuted(false);
      session.pushAudio(briefWord().slice(1751));
      session.pushAudio(silence);
      expect(speechStarted).not.toHaveBeenCalled();
      await session.close();
    }
    const session = await open();
    session.pushAudio(briefWord());
    expect(speechStarted).toHaveBeenCalledOnce();
    session.pushAudio(silence);
    expect(state).toHaveBeenCalledWith("thinking");
    await vi.waitFor(() => expect(heard).toHaveBeenCalledOnce());
    expect(transcript).toHaveBeenCalledExactlyOnceWith("user", "yes", true);
    await session.close();
  } finally {
    engine.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

it("discards a worker veto and punctuation before transcript or command handling", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mic-input-"));
  const worker = join(dir, "worker");
  const engine = new LocalEngine(worker);
  const heard = vi.fn(async () => "turn" as const);
  const transcript = vi.fn();
  try {
    await writeFile(
      worker,
      `#!/bin/sh
read -r line
echo '{"id":1,"done":true,"speech":false,"text":"Goodbye."}'
read -r line
echo '{"id":2,"done":true,"speech":true,"text":"..."}'
read -r line
echo '{"id":3,"done":true,"speech":true,"text":"Go, go!"}'
`,
      { mode: 0o700 },
    );
    const session = await engine.open(
      { mode: "agent", personId: "sam", spaceId: "garden", language: "en" },
      {
        heard,
        delegate: vi.fn(),
        sink: {
          state: vi.fn(),
          transcript,
          audio: vi.fn(),
          flush: vi.fn(),
          error: vi.fn(),
          ended: vi.fn(),
        },
      },
    );
    for (let i = 0; i < 3; i++) {
      session.pushAudio(briefWord());
      session.commit();
    }
    await vi.waitFor(() => expect(transcript).toHaveBeenCalledWith("user", "Go, go!", true));
    expect(transcript).toHaveBeenCalledOnce();
    expect(heard).toHaveBeenCalledOnce();
    await session.close();
  } finally {
    engine.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
