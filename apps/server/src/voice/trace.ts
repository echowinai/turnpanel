import { createWriteStream } from "node:fs";
import { join } from "node:path";
import type { VoiceInput } from "@turnpanel/api/voice-live";

type Fields = Record<string, string | number | boolean | undefined>;
export type Trace = (stage: string, fields?: Fields) => void;

/** One writer for all sessions. Never accepts raw events, text, audio or errors. */
export function voiceLog(dir: string) {
  const stream = createWriteStream(join(dir, "voice-debug.jsonl"), { flags: "a", mode: 0o600 });
  stream.on("error", () => console.warn("Cannot write voice diagnostics"));
  return {
    close: () => stream.end(),
    session(sessionId: string) {
      const ids: Fields = {};
      const chunks = new Map<number, Fields>();
      const write: Trace = (stage, fields) => {
        if (stream.destroyed || stream.writableNeedDrain) return;
        stream.write(`${JSON.stringify({ at: Date.now(), sessionId, ...ids, stage, ...fields })}\n`);
      };
      return {
        write,
        bind(fields: Fields) {
          Object.assign(ids, fields);
        },
        line(messageId: string) {
          const saved = { ...ids, messageId };
          return ((stage, fields) => {
            const row = { ...saved, ...fields };
            if (stage === "chunk.sent" && typeof fields?.seq === "number") {
              chunks.set(fields.seq, row);
              if (chunks.size > 4096) chunks.delete(chunks.keys().next().value as number);
            }
            write(stage, row);
          }) satisfies Trace;
        },
        client(e: Extract<VoiceInput, { type: "voice_debug" }>) {
          const chunk = chunks.get(e.seq ?? -1);
          write(e.stage, {
            ...chunk,
            clientAt: e.at,
            seq: e.seq,
            clientChecksum: e.checksum,
            reason: e.reason,
          });
        },
      };
    },
  };
}
export type VoiceTrace = ReturnType<ReturnType<typeof voiceLog>["session"]>;
