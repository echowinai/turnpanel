import { ApiError } from "@turnpanel/api";
import type { VoiceSettingsView } from "@turnpanel/api/tools/voice";
import * as voiceTools from "@turnpanel/api/tools/voice";
import { VOICE_DOWN_SAMPLE_RATE, VOICE_UP_SAMPLE_RATE } from "@turnpanel/api/voice-live";
import type { ToolRegistry } from "../registry/registry.js";
import type { VoiceSessions } from "./sessions.js";
import type { VoiceCredentials, VoiceSettingsStore } from "./settings.js";
import type { VoiceEngine } from "./types.js";

export interface VoiceToolsDeps {
  sessions: VoiceSessions;
  settings: VoiceSettingsStore;
  credentials: VoiceCredentials;
  local?: VoiceEngine;
  gemini: VoiceEngine;
}

export function registerVoiceTools(registry: ToolRegistry, deps: VoiceToolsDeps): void {
  const { sessions, settings } = deps;

  const view = (personId: string): VoiceSettingsView => {
    const modes = settings.modes();
    const local = deps.local?.availability("agent");
    const agent = !modes.agent
      ? { available: false as const, reason: "An admin has turned this off for the organization." }
      : (local ?? {
          available: false as const,
          reason: "Run local voice setup on the server and restart it.",
        });
    return {
      localAvailable: agent.available,
      settings: settings.person(personId),
      modes,
      effective: { agent },
      voices: { local: local?.available ? settings.installed : [], gemini: [] },
    };
  };

  const person = (personId: string | undefined): string => {
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");
    return personId;
  };

  registry.implement(voiceTools.voicePreview, async () => {
    throw new ApiError("unavailable", "Voice previews are disabled.");
  });

  registry.implement(voiceTools.voiceStart, async (input, ctx) => {
    const spaceId = ctx.spaceId;
    if (!spaceId) throw new ApiError("invalid_input", "Voice works in a space. Say which one.");
    if (input.engine === "gemini") throw new ApiError("unavailable", "Choose local Director voice.");
    const started = await sessions.start(ctx.principal, spaceId, {
      ...input,
      engine: "local",
      director: true,
    });
    // `voice.session_started` is recorded by the session manager, which also records the end.
    return {
      sessionId: started.sessionId,
      topic: started.topic,
      mode: started.mode,
      engine: started.engine,
      uplink: { sampleRate: VOICE_UP_SAMPLE_RATE, codec: "pcm16" as const },
      downlink: { sampleRate: VOICE_DOWN_SAMPLE_RATE, codec: "pcm16" as const },
    };
  });

  registry.implement(voiceTools.voiceStop, async (input, ctx) => {
    if (ctx.principal.caller === "director" && input.spokenNoteId)
      await sessions.stopSpoken(ctx.principal, input.spokenNoteId);
    else if (ctx.principal.caller === "session" && input.sessionId)
      await sessions.stop(input.sessionId, person(ctx.principal.personId));
    else throw new ApiError("forbidden", "Use the reference from your own voice request.");
    return { ok: true as const };
  });

  registry.implement(voiceTools.voiceSettingsGet, (_input, ctx) => view(person(ctx.principal.personId)));

  registry.implement(voiceTools.voiceSettingsSet, async (input, ctx) => {
    const id = person(ctx.principal.personId);
    if (input.settings.localSpeech && !settings.installed.includes(input.settings.localSpeech))
      throw new ApiError("unavailable", "This speech engine is not installed.");
    settings.setPerson(id, input.settings);
    return view(id);
  });

  registry.implement(voiceTools.voiceDefaultsSet, async (input) => {
    const modes = settings.setModes(input.modes);
    if (!modes.agent) await sessions.stopActive();
    return modes;
  });
}

/** Retain the Gemini sample implementation separately from the product tools. */
export async function geminiPreview(
  deps: VoiceToolsDeps,
  personId: string,
  spaceId: string,
  geminiVoice: string,
) {
  const { credentials, settings } = deps;
  // Keep the sample separate from VoiceSessions so it cannot replace a live conversation.
  const done = Promise.withResolvers<void>();
  const sample = new Int16Array(VOICE_DOWN_SAMPLE_RATE * 8);
  let length = 0;
  const session = await deps.gemini.open(
    {
      mode: "agent",
      personId,
      spaceId,
      preview: true,
      geminiVoice,
      language: settings.person(personId).language,
      geminiKey: credentials.gemini(personId, spaceId)?.key,
    },
    {
      delegate: async () => "",
      heard: async () => "turn",
      sink: {
        state() {},
        transcript() {},
        flush() {},
        audio(pcm) {
          const chunk = pcm.subarray(0, sample.length - length);
          sample.set(chunk, length);
          length += chunk.length;
          if (length === sample.length) done.resolve();
        },
        error: () => done.resolve(),
        ended: () => done.resolve(),
      },
    },
  );
  try {
    await done.promise;
    if (!length) throw new ApiError("unavailable", "Gemini returned no audio. Try the preview again.");
    return { pcm: Buffer.from(sample.buffer, 0, length * 2).toString("base64") };
  } finally {
    await session.close();
  }
}
