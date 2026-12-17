import { ApiError, newId } from "@turnpanel/api";
import type { VoiceInput } from "@turnpanel/api/voice-live";
import { JobBridge } from "./job-bridge.js";
import type { JobPort } from "./job-port.js";
import type { VoiceCredentials, VoiceSettingsStore } from "./settings.js";
import type {
  EngineSession,
  VoiceEngine,
  VoiceService,
  VoiceSession,
  VoiceSink,
  VoiceStartRequest,
} from "./types.js";

type EndReason = Parameters<VoiceSession["stop"]>[0];

export interface VoiceServiceOptions {
  local?: VoiceEngine;
  gemini: VoiceEngine;
  settings: VoiceSettingsStore;
  credentials: VoiceCredentials;
  jobs: JobPort;
  newSessionId?: () => string;
}

/**
 * The one voice service (voice.md section 2): picks the engine for a mode, wires what was said to the job and
 * what the job answers back to the speaker, and hands the caller a session to push audio into.
 */
export class VoiceServiceImpl implements VoiceService {
  constructor(private readonly o: VoiceServiceOptions) {}

  async start(request: VoiceStartRequest, sink: VoiceSink): Promise<VoiceSession> {
    const { mode, personId, spaceId } = request;
    if (!this.o.settings.modes()[mode]) {
      throw new ApiError("forbidden", `An admin has turned off ${modeName(mode)} for this organization.`);
    }
    const engine = request.engine === "local" ? this.o.local : this.o.gemini;
    if (!engine) throw new ApiError("unavailable", "Local voice is not configured.");
    const gate = engine.availability(mode);
    if (!gate.available) throw new ApiError("unavailable", gate.reason);
    const prefs = this.o.settings.person(personId);
    const key = engine.id === "gemini" ? this.o.credentials.gemini(personId, spaceId)?.key : undefined;
    const bridge = new JobBridge(this.o.jobs, {
      principal: request.principal,
      spaceId,
      jobId: request.jobId,
    });
    const abort = new AbortController();
    let ended = false;
    let engineSession: EngineSession | undefined;
    const id = (this.o.newSessionId ?? (() => newId("voiceSession")))();

    const finish = async (reason: NonNullable<EndReason>) => {
      if (ended) return;
      ended = true;
      abort.abort();
      bridge.close();
      const closing = engineSession?.close();
      sink.ended(reason);
      await closing?.catch(() => undefined);
    };

    // What the engine can say about the session, as seen from outside.
    const guarded: VoiceSink = {
      ...sink,
      ended: (reason) => void finish(reason),
    };

    engineSession = await engine.open(
      {
        mode,
        language: request.language ?? prefs.language,
        personId,
        spaceId,
        geminiKey: key,
        geminiVoice: prefs.geminiVoice,
      },
      {
        sink: guarded,
        delegate: (text, progress, signal) => {
          signal.addEventListener("abort", () => undefined, { once: true });
          return bridge.delegate(text, progress, signal);
        },
      },
    );

    const live = engineSession;
    return {
      id,
      mode,
      engine: engine.id,
      pushAudio: (pcm) => {
        if (!ended) live.pushAudio(pcm);
      },
      control: (input: VoiceInput) => {
        if (ended) return;
        if (input.type === "barge_in") live.interrupt();
        else if (input.type === "mute") live.setMuted(input.muted);
        else if (input.type === "commit") live.commit();
        else if (input.type === "local_speak" && engine.id === "local") live.speak(input.text, input.voice);
      },
      stop: (reason = "stopped") => finish(reason as NonNullable<EndReason>),
    };
  }
}

export function modeName(_mode: VoiceStartRequest["mode"]): string {
  return "the voice agent";
}
