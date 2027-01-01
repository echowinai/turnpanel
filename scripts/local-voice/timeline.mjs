// Print timings only, never transcript or audio data.
import { readFileSync } from "node:fs";

const [, , path = ".dev/data/voice-debug.jsonl", turn] = process.argv;
const rows = readFileSync(path, "utf8")
  .split("\n")
  .flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
const target = rows.findLast((r) => r.turnId && (!turn || turn === r.turnId));
if (!target) throw new Error("No matching voice turn");
let start, prev;
const seen = new Set();
const frequent = new Set([
  "chunk.emit",
  "chunk.sent",
  "play.start",
  "play.enqueue",
  "play.end",
  "message.delta",
  "part.send",
  "worker.append",
]);
for (const r of rows) {
  if (
    r.sessionId !== target.sessionId ||
    (r.turnId !== target.turnId && !(r.utterance && r.utterance === target.utterance && !r.turnId))
  )
    continue;
  const key = [r.stage, r.line, r.messageId].join("/");
  if (
    frequent.has(r.stage) &&
    seen.has(key) &&
    !r.reason &&
    !(r.clientChecksum !== undefined && r.clientChecksum !== r.checksum)
  )
    continue;
  seen.add(key);
  start ??= r.at;
  prev ??= r.at;
  console.log(
    `+${r.at - start}ms`,
    `gap=${r.at - prev}ms`,
    r.stage,
    r.turnId ?? "",
    r.messageId ?? "",
    r.line ?? "",
    r.chunk ?? "",
    r.reason ?? "",
    r.clientChecksum !== undefined && r.checksum !== undefined && r.clientChecksum !== r.checksum
      ? "CHECKSUM MISMATCH"
      : "",
  );
  prev = r.at;
}
