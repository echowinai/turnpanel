import { ApiError } from "@turnpanel/api";
import * as voiceTools from "@turnpanel/api/tools/voice";
import { GEMINI_VOICES, type VoiceSettingsView } from "@turnpanel/api/tools/voice";
import { VOICE_DOWN_SAMPLE_RATE, VOICE_UP_SAMPLE_RATE, type VoiceMode } from "@turnpanel/api/voice-live";
import type { ToolRegistry } from "../registry/registry.js";
import type { VoiceSessions } from "./sessions.js";
import type { VoiceCredentials, VoiceSettingsStore } from "./settings.js";
import type { VoiceEngine } from "./types.js";

export interface VoiceToolsDeps {
  sessions: VoiceSessions;
  settings: VoiceSettingsStore;
  credentials: VoiceCredentials;
  gemini: VoiceEngine;
}

export function registerVoiceTools(registry: ToolRegistry, deps: VoiceToolsDeps): void {
  const { sessions, settings, credentials } = deps;

  const view = async (personId: string, spaceId: string | undefined): Promise<VoiceSettingsView> => {
    const modes = settings.modes();
    const effective = (mode: VoiceMode) => {
      if (!modes[mode])
        return { available: false as const, reason: "An admin has turned this off for the organization." };
      {
        const gate = deps.gemini.availability(mode);
        if (!gate.available) return gate;
        if (spaceId && !credentials.gemini(personId, spaceId)) {
          return {
            available: false as const,
            reason:
              "No Gemini key. Add a secret called voice.gemini to the space, or ask an admin to share an organization key.",
          };
        }
        return gate;
      }
    };
    return {
      settings: settings.person(personId),
      modes,
      effective: { agent: effective("agent") },
      voices: { gemini: [...GEMINI_VOICES] },
    };
  };

  const person = (personId: string | undefined): string => {
    if (!personId) throw new ApiError("unauthenticated", "Sign in first.");
    return personId;
  };

  registry.implement(voiceTools.voiceStart, async (input, ctx) => {
    const spaceId = ctx.spaceId;
    if (!spaceId) throw new ApiError("invalid_input", "Voice works in a space. Say which one.");
    // The service checks the mode switch, the engine and the key, and says what to do when one is missing.
    const started = await sessions.start(ctx.principal, spaceId, input);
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
    await sessions.stop(input.sessionId, person(ctx.principal.personId));
    return { ok: true as const };
  });

  registry.implement(voiceTools.voiceSettingsGet, (input, ctx) =>
    view(person(ctx.principal.personId), input.spaceId),
  );

  registry.implement(voiceTools.voiceSettingsSet, async (input, ctx) => {
    const id = person(ctx.principal.personId);
    settings.setPerson(id, input.settings);
    return view(id, input.spaceId);
  });

  registry.implement(voiceTools.voiceDefaultsSet, (input) => settings.setModes(input.modes));
}
