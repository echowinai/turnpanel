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

it.each(["soprano", "trelis"] as const)(
  "streams a Director reply to %s as one open line that gets its words as they arrive",
  async (model) => {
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
        { id: 1, text: "I checked the staging", model, more: true, smooth: true },
        { append: 1, text: "deploy, and it", more: true },
        { append: 1, text: "looks healthy.", more: false },
      ]);
    } finally {
      await session.close();
      engine.shutdown();
    }
  },
);
