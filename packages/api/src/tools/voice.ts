import { z } from "zod";
import { defineTool, exposedTo } from "../tool.js";
import { voiceMode } from "../voice-live.js";

/** The voice service's tools (voice.md). Audio itself travels on the `voice:<sessionId>` stream topic. */

/** Gemini Live's prebuilt voices. */
export const GEMINI_VOICES = ["Puck", "Charon", "Kore", "Fenrir", "Aoede", "Leda", "Orus", "Zephyr"] as const;
/** The name a Gemini API key is stored under: a personal or space secret, or a workspace secret made available to the space. */
export const GEMINI_KEY_SECRET = "voice.gemini";

export const voiceSettings = z.object({
  localSpeech: z.enum(["trelis", "soprano"]),
  geminiVoice: z.enum(GEMINI_VOICES),
  /** A BCP 47 language tag such as en; used by the voice agent. */
  language: z.string().min(2).max(16),
});
export type VoiceSettings = z.infer<typeof voiceSettings>;
export type LocalSpeech = VoiceSettings["localSpeech"];
export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  localSpeech: "soprano",
  geminiVoice: "Puck",
  language: "en",
};

export const voiceModes = z.object({ agent: z.boolean() });
export type VoiceModes = z.infer<typeof voiceModes>;

const availability = z.union([
  z.object({ available: z.literal(true) }),
  z.object({ available: z.literal(false), reason: z.string(), missingKey: z.literal(true).optional() }),
]);

export const voiceSettingsView = z.object({
  localAvailable: z.boolean(),
  settings: voiceSettings,
  /** The workspace's switch for each mode (an admin sets them). */
  modes: voiceModes,
  /** Whether each mode can start now, and why not. */
  effective: z.object({ agent: availability }),
  voices: z.object({ local: z.array(voiceSettings.shape.localSpeech), gemini: z.array(z.string()) }),
});
export type VoiceSettingsView = z.infer<typeof voiceSettingsView>;

export const voicePreview = defineTool({
  name: "voice.preview",
  description: "Voice previews are unavailable for local speech.",
  input: voiceSettings.pick({ geminiVoice: true }),
  output: z.object({ pcm: z.string().min(1) }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["geminiVoice"],
});

export const voiceStart = defineTool({
  name: "voice.start",
  description:
    "Start a local conversation with Director. Returns the stream topic to subscribe to: microphone audio goes up as binary frames and speech and transcripts come back on it.",
  input: z.object({
    engine: z.enum(["local", "gemini"]).optional(),
    director: z.boolean().optional(),
    mode: voiceMode,
    /** The current Director job for product calls. */
    jobId: z.string().optional(),
    language: z.string().min(2).max(16).optional(),
  }),
  output: z.object({
    sessionId: z.string(),
    topic: z.string(),
    mode: voiceMode,
    engine: z.enum(["local", "gemini"]),
    uplink: z.object({ sampleRate: z.number().int(), codec: z.literal("pcm16") }),
    downlink: z.object({ sampleRate: z.number().int(), codec: z.literal("pcm16") }),
  }),
  access: "act",
  exposure: exposedTo("session"),
  scope: "space",
  auditInput: ["mode", "jobId"],
});

export const voiceStop = defineTool({
  name: "voice.stop",
  description:
    "End voice only. A signed-in client passes sessionId. Director passes spokenNoteId from the current voice.spoken note only when explicitly asked to end voice. Chat and jobs continue.",
  input: z
    .object({
      sessionId: z.string().min(1).optional(),
      spokenNoteId: z
        .string()
        .regex(/^msg_[a-zA-Z0-9_-]{1,80}$/)
        .optional(),
    })
    .refine((v) => !!v.sessionId !== !!v.spokenNoteId, "Supply exactly one voice reference."),
  output: z.object({ ok: z.literal(true) }),
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const voiceSettingsGet = defineTool({
  name: "voice.settings.get",
  annotations: { readOnlyHint: true },
  description: "Your local voice choices, installed speech engines and organization voice policy.",
  input: z.object({ spaceId: z.string().optional() }),
  output: voiceSettingsView,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const voiceSettingsSet = defineTool({
  name: "voice.settings.set",
  description: "Change your local speech engine or language.",
  input: z.object({ spaceId: z.string().optional(), settings: voiceSettings.partial() }),
  output: voiceSettingsView,
  access: "self",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});

export const voiceDefaultsSet = defineTool({
  name: "voice.defaults.set",
  description: "Turn each voice mode on or off for the whole organization.",
  input: z.object({ modes: voiceModes.partial() }),
  output: voiceModes,
  access: "workspace_admin",
  director: "allow",
  exposure: exposedTo("session"),
  scope: "workspace",
});
