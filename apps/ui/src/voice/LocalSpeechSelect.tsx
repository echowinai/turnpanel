import type { VoiceSettingsView } from "@turnpanel/api/tools/voice";
import { useTool, useToolMutation } from "../api/hooks";
import { toast } from "../design/toast";

export function localSpeechOptions(data: VoiceSettingsView | undefined) {
  const voices = data?.voices;
  // Only offer engines the worker reports. Never rewrite a preference on load.
  const local = voices && "local" in voices ? voices.local : undefined;
  return (["trelis", "soprano"] as const).filter((engine) => Array.isArray(local) && local.includes(engine));
}

export function LocalSpeechSelect({ spaceId }: { spaceId: string }) {
  const settings = useTool("voice.settings.get", { spaceId });
  const save = useToolMutation("voice.settings.set", {
    onSuccess: async () => {
      await settings.refetch();
    },
    onError: () => toast("Could not save the local speech engine."),
  });
  const options = localSpeechOptions(settings.data);
  if (!options.length) return null;
  if (options.length === 1) {
    return <span className="text-ui text-ink-muted">{options[0] === "trelis" ? "Trelis" : "Soprano"}</span>;
  }
  const selected = settings.data?.settings.localSpeech;
  return (
    <fieldset className="flex items-center justify-between gap-2 px-2 py-1 text-ui">
      <legend className="sr-only">Local speech engine</legend>
      <span className="text-ink-muted">Local voice</span>
      <div className="flex gap-1 rounded-full bg-well p-1">
        {options.map((localSpeech) => (
          <button
            key={localSpeech}
            type="button"
            aria-pressed={selected === localSpeech}
            disabled={save.isPending || !selected}
            className="min-h-8 rounded-full px-2 text-ink-muted hover:text-ink aria-pressed:bg-sheet aria-pressed:text-ink aria-pressed:shadow-sm"
            onClick={() => {
              if (localSpeech !== selected) save.mutate({ spaceId, settings: { localSpeech } });
            }}
          >
            {localSpeech === "trelis" ? "Trelis" : "Soprano"}
          </button>
        ))}
      </div>
    </fieldset>
  );
}
