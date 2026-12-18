import { ApiError } from "@turnpanel/api";
import {
  DEFAULT_VOICE_SETTINGS,
  GEMINI_KEY_SECRET,
  type LocalSpeech,
  type VoiceModes,
  type VoiceSettings,
  voiceModes,
  voiceSettings,
} from "@turnpanel/api/tools/voice";
import type { SpaceSecrets } from "../secrets/store.js";
import type { WorkspaceSecrets } from "../secrets/workspace-secrets.js";
import type { Database } from "../storage/database.js";

/**
 * Where the voice choices live: the workspace's switch for each mode, and each person's own settings, both
 * in the directory's `workspace.settings` JSON under `voice` (data-schemas.md). No audio and no transcript is
 * kept anywhere (voice.md section 6).
 */

interface Stored {
  modes?: Partial<VoiceModes>;
  people?: Record<string, Partial<VoiceSettings>>;
}

const ALL_ON: VoiceModes = { agent: true };

export class VoiceSettingsStore {
  constructor(
    private readonly cluster: Database,
    readonly installed: LocalSpeech[] = ["soprano", "trelis"],
  ) {}

  private read(): { all: Record<string, unknown>; voice: Stored } {
    const row = this.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    const all = row ? (JSON.parse(row.settings) as Record<string, unknown>) : {};
    return { all, voice: (all.voice as Stored | undefined) ?? {} };
  }

  private write(change: (voice: Stored) => void): void {
    this.cluster.transaction(() => {
      const { all, voice } = this.read();
      if (!this.cluster.get("select 1 as one from workspace limit 1")) {
        throw new ApiError("unavailable", "This organization isn't set up yet.");
      }
      change(voice);
      all.voice = voice;
      this.cluster.run("update workspace set settings = ?", [JSON.stringify(all)]);
    });
  }

  modes(): VoiceModes {
    return { ...ALL_ON, ...voiceModes.partial().parse(this.read().voice.modes ?? {}) } as VoiceModes;
  }

  setModes(change: Partial<VoiceModes>): VoiceModes {
    this.write((voice) => {
      voice.modes = { ...this.modes(), ...change };
    });
    return this.modes();
  }

  person(personId: string): VoiceSettings {
    const saved = this.read().voice.people?.[personId];
    const { localSpeech, geminiVoice, language } = voiceSettings.shape;
    const selected = localSpeech.safeParse(saved?.localSpeech).data ?? DEFAULT_VOICE_SETTINGS.localSpeech;
    // Never write a temporary substitution back over a person's choice.
    return {
      localSpeech: this.installed.includes(selected) ? selected : DEFAULT_VOICE_SETTINGS.localSpeech,
      geminiVoice: geminiVoice.safeParse(saved?.geminiVoice).data ?? DEFAULT_VOICE_SETTINGS.geminiVoice,
      language: language.safeParse(saved?.language).data ?? DEFAULT_VOICE_SETTINGS.language,
    };
  }

  setPerson(personId: string, change: Partial<VoiceSettings>): VoiceSettings {
    this.write((voice) => {
      voice.people = { ...voice.people, [personId]: { ...(voice.people?.[personId] ?? {}), ...change } };
    });
    return this.person(personId);
  }
}

export interface GeminiKey {
  key: string;
  source: "person" | "space" | "workspace";
}

/** Where a Gemini key comes from for one person in one space. */
export interface VoiceCredentials {
  gemini(personId: string, spaceId: string): GeminiKey | undefined;
}

/**
 * The key is a secret called `voice.gemini`: the person's own in that space, else the space's, else a workspace
 * secret an admin made available to the space (secrets.md section 1). Only the server reads the value.
 */
export function secretCredentials(o: {
  spaceSecrets: SpaceSecrets;
  workspaceSecrets: WorkspaceSecrets;
}): VoiceCredentials {
  return {
    gemini(personId, spaceId) {
      let rows: ReturnType<ReturnType<SpaceSecrets["secrets"]>["list"]> = [];
      const store = o.spaceSecrets.secrets(spaceId);
      try {
        rows = store.list().filter((s) => s.name === GEMINI_KEY_SECRET);
      } catch {
        // A space whose database can't be opened has no key.
      }
      const own = rows.find((s) => s.scope === "person" && s.userId === personId);
      if (own) return { key: store.reveal(own.id), source: "person" };
      const shared = rows.find((s) => s.scope === "space");
      if (shared) return { key: store.reveal(shared.id), source: "space" };
      const ws = o.workspaceSecrets.get(GEMINI_KEY_SECRET);
      const value = ws?.spaceIds.includes(spaceId) ? o.workspaceSecrets.reveal(GEMINI_KEY_SECRET) : undefined;
      return value ? { key: value, source: "workspace" } : undefined;
    },
  };
}
