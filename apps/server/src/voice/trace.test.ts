import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceInput } from "@turnpanel/api/voice-live";
import { expect, it } from "vitest";
import { voiceLog } from "./trace.js";

it("joins delayed client events to their original line without accepting client text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "voice-log-"));
  try {
    const log = voiceLog(dir);
    const t = log.session("vsn_test");
    t.bind({ turnId: "turn_a", personMessageId: "msg_a" });
    t.line("answer")("chunk.sent", { seq: 1, chunk: 1, line: 3 });
    t.bind({ turnId: "turn_b" });
    const event = voiceInput.parse({
      type: "voice_debug",
      stage: "play.start",
      seq: 1,
      at: 100,
      text: "private",
    });
    if (event.type === "voice_debug") t.client(event);
    await once(log.close(), "close");
    const path = join(dir, "voice-debug.jsonl");
    const data = await readFile(path, "utf8");
    expect(data).not.toContain("private");
    expect(JSON.parse(data.trim().split("\n")[1] ?? "")).toMatchObject({
      turnId: "turn_a",
      messageId: "answer",
      line: 3,
      chunk: 1,
      stage: "play.start",
    });
    expect(
      execFileSync(process.execPath, ["scripts/local-voice/timeline.mjs", path, "turn_a"], {
        encoding: "utf8",
      }),
    ).toContain("play.start");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
