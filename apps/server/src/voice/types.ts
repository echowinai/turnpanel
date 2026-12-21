import type { Principal } from "@turnpanel/api";
import type { LocalSpeech } from "@turnpanel/api/tools/voice";
import type { VoiceInput, VoiceMode, VoiceState } from "@turnpanel/api/voice-live";

/**
 * The voice service (voice.md section 2). The UI and the job layer talk to this one interface; which
 * engine runs behind it (local models or Gemini Live) is decided when a session starts.
 */

export type EngineId = "gemini" | "local";

export interface VoiceStartRequest {
  /** Revoked when the organization stops all sessions, including starts still in flight. */
  startup?: AbortSignal;
  engine?: EngineId;
  director?: boolean;
  principal: Principal;
  personId: string;
  spaceId: string;
  mode: VoiceMode;
  /** The job the person is talking to (`local`), or the one the agent works in (`agent`, optional). */
  jobId?: string;
  language?: string;
}

/** Where a session's output goes: transcripts, state changes, and speech as 16 bit samples at 24 kHz. */
export interface VoiceSink {
  reply?(messageId: string, text: string): void;
  review?(route: string | null): void;
  state(state: VoiceState): void;
  transcript(role: "user" | "assistant", text: string, final: boolean): void;
  audio(pcm: Int16Array, sampleRate: number, sent?: (seq: number) => void): void;
  /** The person talked over the reply: drop what is queued. */
  flush(): void;
  error(code: string, message: string): void;
  ended(reason: "stopped" | "idle" | "error" | "disconnected" | "replaced"): void;
}

export interface VoiceSession {
  debug?: boolean;
  ownsSpokenNote?(noteId: string): boolean;
  readonly id: string;
  readonly mode: VoiceMode;
  readonly engine: EngineId;
  /** 16 kHz mono microphone samples. */
  pushAudio(pcm: Int16Array): void;
  control(input: VoiceInput): void;
  stop(reason?: "stopped" | "idle" | "error" | "disconnected" | "replaced"): Promise<void>;
}

export interface VoiceService {
  /** Starts a session for a person. Rejects with an ApiError that says what to do when the mode can't run. */
  start(request: VoiceStartRequest, sink: VoiceSink): Promise<VoiceSession>;
}

// ---- Engines ------------------------------------------------------------------------------------------

/** What an engine needs from the service around it. */
export interface EngineHost {
  trace?: import("./trace.js").VoiceTrace;
  speechStarted?(): void;
  sink: VoiceSink;
  /**
   * The person finished an utterance (local engine). The service sends the words to the job and answers
   * how they were delivered; what the job says back arrives through `speak` and `turnEnded`.
   */
  capture?(): import("@turnpanel/api/voice-live").VoiceView | undefined;
  heard(
    text: string,
    view?: import("@turnpanel/api/voice-live").VoiceView,
  ): Promise<"turn" | "steer" | "queued">;
  /**
   * Gemini asked for work to be done (`ask_agent`). Resolves with what the job answered, for the talker to
   * say. `progress` passes short spoken notes while the job works.
   */
  delegate(text: string, progress: (note: string) => void, signal: AbortSignal): Promise<string>;
}

export interface EngineInit {
  mode: VoiceMode;
  language: string;
  personId: string;
  spaceId: string;
  /** Where Gemini's key and voice come from; unused by the local engine. */
  geminiKey?: string;
  localSpeech?: LocalSpeech;
  geminiVoice?: string;
  preview?: boolean;
}

export interface EngineSession {
  pushAudio(pcm: Int16Array): void;
  readyForAlert?(): boolean;
  /** Continue a Director message, or drain its remaining audio when final. */
  speakPart?(id: string, text: string, final: boolean, model: LocalSpeech): void;
  speak(text: string, model: LocalSpeech, alert?: boolean): void;
  /** Stop speaking now and drop queued speech. */
  supersede?(): void;
  interrupt(): void;
  /** End the current utterance now instead of waiting for a pause. */
  commit(): void;
  setMuted(muted: boolean): void;
  /** The job's turn ended. Lets the session go back to listening if nothing is left to say. */
  turnEnded(): void;
  close(): Promise<void>;
}

export interface VoiceEngine {
  readonly id: EngineId;
  /** Whether sessions of this mode can start now and, if not, why, in words that say what to do. */
  availability(mode: VoiceMode): { available: true } | { available: false; reason: string };
  open(init: EngineInit, host: EngineHost): Promise<EngineSession>;
}
