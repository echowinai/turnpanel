/** Real synthesis and recognition, in memory, with no device or external service. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { LocalEngine } from "../../apps/server/src/voice/local-engine.js";

const root = fileURLToPath(new URL(".", import.meta.url));

it.skipIf(!existsSync(join(root, "weights/onnx/soprano_decoder.onnx")))(
  "rejects repeated pitched noise between quiet answers on one warm worker",
  async () => {
    const engine = new LocalEngine(join(root, "run.sh"));
    const output: number[] = [];
    const heard: string[] = [];
    const transcript = vi.fn();
    const error = vi.fn();
    const start = vi.fn();
    let state = "listening";
    const session = await engine.open(
      { mode: "agent", personId: "sam", spaceId: "garden", language: "en", localSpeech: "soprano" },
      {
        speechStarted: start,
        delegate: vi.fn(),
        heard: async (text) => {
          heard.push(text);
          return "turn";
        },
        sink: {
          audio: (samples) => output.push(...samples),
          state: (value) => {
            state = value;
          },
          transcript,
          error,
          flush: vi.fn(),
          ended: vi.fn(),
        },
      },
    );
    const idle = new Int16Array(16000);
    const feed = (pcm: Int16Array) => {
      for (let i = 0; i < pcm.length; i += 517) session.pushAudio(pcm.subarray(i, i + 517));
    };
    const settled = () =>
      vi.waitFor(
        () => {
          expect(error).not.toHaveBeenCalled();
          expect(state).toBe("listening");
        },
        { timeout: 18000 },
      );
    const harmonic = Int16Array.from({ length: 6 * 320 }, (_, i) => {
      const phase = (2 * Math.PI * 200 * i) / 16000;
      const gain = Math.floor(i / 320) % 2 ? 600 : 400;
      return gain * (Math.sin(phase) + 0.5 * Math.sin(2 * phase));
    });
    const rejected = async (before: number) => {
      await vi.waitFor(() => expect(state === "listening" || heard.length > before).toBe(true), {
        timeout: 18000,
      });
      expect(heard).toHaveLength(before);
      expect(transcript.mock.calls.filter(([role]) => role === "user")).toHaveLength(before);
      expect(error).not.toHaveBeenCalled();
    };
    const rejectHarmonic = async () => {
      const before = heard.length;
      const hits = start.mock.calls.length;
      feed(harmonic);
      feed(idle);
      expect(start).toHaveBeenCalledTimes(hits + 1);
      await rejected(before);
    };
    try {
      await rejectHarmonic();
      for (const word of ["Yes.", "Stop."]) {
        output.length = 0;
        session.speak(word, "soprano");
        await settled();
        expect(output.length).toBeGreaterThan(3200);
        const peak = output.reduce((p, v) => Math.max(p, Math.abs(v)), 0);
        const answer = Int16Array.from(
          { length: Math.floor(output.length / 1.5) },
          (_, i) => ((output[Math.floor(i * 1.5)] ?? 0) * 1800) / peak,
        );
        const before = heard.length;
        for (const hz of [95, 175, 260, 340]) {
          for (let i = 0; i < 30; i++) feed(idle);
          // A fading harmonic passes the pitch and envelope checks.
          // Reject it before decoding, even if the recognizer could produce words.
          const hits = start.mock.calls.length;
          feed(
            Int16Array.from({ length: 10000 }, (_, i) => {
              const phase = (2 * Math.PI * hz * i) / 16000;
              return 3000 * Math.exp((-6 * i) / 16000) * (Math.sin(phase) + 0.4 * Math.sin(2 * phase));
            }),
          );
          expect(start).toHaveBeenCalledTimes(hits + 1);
          if (hz === 175) session.commit();
          feed(idle);
          await rejected(before);
        }
        await rejectHarmonic();
        // Ramp gain through the word instead of holding a fixed level.
        feed(answer.map((v, i) => v * (0.75 + i / answer.length)));
        feed(idle);
        await vi.waitFor(() => expect(heard).toHaveLength(before + 1), { timeout: 3000 });
        expect(heard[before]?.toLowerCase().replace(/[^a-z]/g, "")).toBe(word.slice(0, -1).toLowerCase());
        session.turnEnded();
        await settled();
      }
    } finally {
      await session.close();
      engine.shutdown();
    }
  },
  40000,
);
