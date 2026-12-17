import { encodeVoiceFrame, voiceEvent } from "@turnpanel/api/voice-live";
import type { ApiClient } from "../api/client";
import type { Channel, StreamClient } from "../api/stream";
import { speechFor } from "../voice/frames";

type Operation =
  | { pcm: Int16Array }
  | { text: string; voice: "male" | "female"; play: (pcm: Int16Array) => void };

// A session covers just one recording or playback. No microphone is open while waiting for Director.
export async function localSpeech(
  api: ApiClient,
  stream: StreamClient | null | undefined,
  space: string,
  jobId: string,
  signal: AbortSignal,
  op: Operation,
) {
  if (!stream) throw new Error("Reconnect to TurnPanel to use voice.");
  signal.throwIfAborted();
  const { sessionId, topic, engine } = await api.callTool(
    "voice.start",
    { mode: "agent", engine: "local", jobId },
    { space },
  );
  let channel: Channel | undefined;
  const result = Promise.withResolvers<string>();
  const abort = () => result.reject(signal.reason);
  const timer = setTimeout(() => result.reject(new Error("Speech timed out. Try again.")), 95000);
  try {
    signal.throwIfAborted();
    if (engine !== "local") throw new Error("This server does not support local speech.");
    let sent = false;
    let received = 0;
    channel = stream.open(topic as `voice:${string}`, {
      onError: (_, message) => result.reject(new Error(message)),
      onBinary(data, sub) {
        if ("pcm" in op || signal.aborted) return;
        const frame = speechFor(sub, data);
        if (!frame) return;
        if (frame.seq !== ++received) return result.reject(new Error("Audio connection interrupted."));
        op.play(frame.pcm);
      },
      onEvent(raw) {
        const parsed = voiceEvent.safeParse(raw);
        if (!parsed.success || !channel || signal.aborted) return;
        const e = parsed.data;
        if (e.type === "error") result.reject(new Error(e.message));
        if (e.type === "ended") result.reject(new Error("Local voice session ended."));
        if (e.type === "transcript" && e.final && "pcm" in op) result.resolve(e.text);
        if (e.type !== "state" || e.state !== "listening") return;
        if (sent) {
          if (!("pcm" in op) && received) result.resolve("");
          else result.reject(new Error("No speech received. Try again."));
          return;
        }
        sent = true;
        if ("pcm" in op) {
          let seq = 0;
          for (let i = 0; i < op.pcm.length; i += 8192) {
            channel.sendBinary(
              encodeVoiceFrame({
                sub: channel.id,
                seq: ++seq,
                sampleRate: 16000,
                pcm: op.pcm.subarray(i, i + 8192),
              }),
            );
          }
          channel.input({ type: "commit" });
        } else channel.input({ type: "local_speak", text: op.text, voice: op.voice });
      },
    });
    signal.addEventListener("abort", abort, { once: true });
    return await result.promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    channel?.close();
    void api.callTool("voice.stop", { sessionId }).catch(() => undefined);
  }
}
