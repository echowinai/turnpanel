import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalEngine } from "./local-engine.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "local-engine-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("streams a Director reply to Soprano as one open line that gets its words as they arrive", async () => {
  const model = "soprano";
  const log = join(dir, "requests");
  const worker = join(dir, "worker");
  // Stands in for the speech models: an open line answers with audio at once and ends when it is closed.
  await writeFile(
    worker,
    `#!/bin/sh
while read -r line; do
  echo "$line" >> "${log}"
  case "$line" in
    *'"more":true'*) echo '{"id":1,"audio":"AQ==","sampleRate":24000,"format":"s16le-mono"}'
    echo '{"id":1,"audio":"////fw==","sampleRate":24000,"format":"s16le-mono"}'
    echo '{"id":1,"audio":"AQACAA==","sampleRate":32000,"format":"s16le-mono"}'
    echo '{"id":1,"audio":"AQACAA==","sampleRate":24000,"format":"s16le-mono"}' ;;
    *'"more":false'*) echo '{"id":1,"done":true}' ;;
  esac
done
`,
    { mode: 0o700 },
  );
  const engine = new LocalEngine(worker);
  const audio = vi.fn();
  const states: string[] = [];
  const session = await engine.open(
    { localSpeech: model } as never,
    {
      sink: {
        state: (state: string) => states.push(state),
        transcript: () => {},
        audio,
        flush: () => {},
        error: () => {},
        ended: () => {},
      },
      heard: async () => "turn",
    } as never,
  );
  try {
    session.speakPart?.("status", "I checked the staging", false, model);
    // Speech is heard while the line is still open.
    await vi.waitFor(() => expect(audio).toHaveBeenCalledWith(new Int16Array([1, 2]), 24000));
    expect(states).toEqual(["speaking"]);
    expect(audio).toHaveBeenCalledTimes(1);
    session.speakPart?.("status", "deploy, and it", false, model);
    session.speakPart?.("status", "looks healthy.", true, model);
    await vi.waitFor(() => expect(states).toEqual(["speaking", "listening"]));
    const sent = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(sent).toEqual([
      { id: 1, text: "I checked the staging", model, more: true },
      { append: 1, text: "deploy, and it", more: true },
      { append: 1, text: "looks healthy.", more: false },
    ]);
  } finally {
    await session.close();
    engine.shutdown();
  }
});

it("reports a failed warm start without waiting for speech or exposing stderr", async () => {
  const worker = join(dir, "worker");
  await writeFile(worker, "#!/bin/sh\necho private-detail >&2\nexit 1\n", { mode: 0o700 });
  const engine = new LocalEngine(worker);
  const error = vi.fn();
  const session = await engine.open({ localSpeech: "soprano" } as never, { sink: { error } } as never);
  try {
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(error).toHaveBeenCalledWith(
      "worker_failed",
      "Local speech stopped. Check the worker installation.",
    );
  } finally {
    await session.close();
    engine.shutdown();
  }
});

it("reports a shared startup failure once per open session and drains all queued lines", async () => {
  const worker = join(dir, "worker");
  // Fail only after the first request, with other sessions sharing this process.
  await writeFile(worker, "#!/bin/sh\nread -r request\necho private-detail >&2\nexit 1\n", { mode: 0o700 });
  const engine = new LocalEngine(worker);
  const open = async () => {
    const sink = {
      error: vi.fn(),
      state: vi.fn(),
      transcript: vi.fn(),
      audio: vi.fn(),
      flush: vi.fn(),
      ended: vi.fn(),
    };
    const session = await engine.open(
      { mode: "agent", personId: "sam", spaceId: "garden", language: "en", localSpeech: "soprano" },
      { sink, delegate: vi.fn(), heard: vi.fn() },
    );
    return { session, sink };
  };
  const [busy, queued, idle, closed] = await Promise.all([open(), open(), open(), open()] as const);
  try {
    busy.session.speak("First line.", "soprano");
    busy.session.speak("Second line.", "soprano");
    // Both an ASR request and an open synthesis line belong to this session.
    const samples = Int16Array.from({ length: 6 * 320 }, (_, i) => {
      const phase = (2 * Math.PI * 200 * i) / 16000;
      return (Math.floor(i / 320) % 2 ? 600 : 400) * (Math.sin(phase) + 0.5 * Math.sin(2 * phase));
    });
    for (const { session, sink } of [queued, closed]) {
      session.pushAudio(samples);
      session.commit();
      expect(sink.state).toHaveBeenLastCalledWith("thinking");
      session.speakPart?.("status", "Still running", false, "soprano");
    }
    await closed.session.close();
    await vi.waitFor(() => expect(idle.sink.error).toHaveBeenCalledTimes(1));
    for (const { session, sink } of [busy, queued, idle]) {
      expect(sink.error.mock.calls).toEqual([
        ["worker_failed", "Local speech stopped. Check the worker installation."],
      ]);
      expect(session.readyForAlert?.()).toBe(true);
    }
    expect(closed.sink.error).not.toHaveBeenCalled();
    expect(busy.sink.state).toHaveBeenLastCalledWith("listening");
    expect(queued.sink.state).toHaveBeenLastCalledWith("listening");
  } finally {
    await Promise.all([busy, queued, idle, closed].map(({ session }) => session.close()));
    engine.shutdown();
  }
});
