import { GEMINI_KEY_SECRET, type VoiceSettings } from "@turnpanel/api/tools/voice";
import { VOICE_DOWN_SAMPLE_RATE } from "@turnpanel/api/voice-live";
import { useEffect, useRef, useState } from "react";
import { useApi, useTool, useToolMutation } from "../api/hooks";
import { Button, field } from "../design/button";
import { FormDialog, Group, Loaded, Outcome, Select, SettingRow, SettingsList } from "../design/kit";
import { applyOutputDevice, loadPreferredDeviceId } from "../voice/audio-devices";
import { localVoiceUnavailable } from "../voice/DirectorVoice";
import { LocalSpeechSelect, localSpeechOptions } from "../voice/LocalSpeechSelect";
import { Playback } from "../voice/playback";

type Voice = VoiceSettings["geminiVoice"];

function PreviewVoice({ spaceId, voice }: { spaceId: string; voice: Voice }) {
  const api = useApi();
  const active = useRef<AbortController | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "playing">("idle");
  const [error, setError] = useState("");
  useEffect(() => () => active.current?.abort(), []);

  function stop() {
    active.current?.abort();
    active.current = null;
    setState("idle");
  }

  async function play() {
    const request = new AbortController();
    active.current = request;
    const { signal } = request;
    setState("loading");
    setError("");
    try {
      const context = new AudioContext();
      signal.addEventListener("abort", () => void context.close().catch(() => undefined), { once: true });
      if (context.state === "suspended") await context.resume();
      await applyOutputDevice(context, loadPreferredDeviceId("output"));
      if (signal.aborted) return;
      const { pcm } = await api.callTool("voice.preview", { geminiVoice: voice }, { space: spaceId, signal });
      if (signal.aborted) return;
      const bytes = Uint8Array.from(atob(pcm), (char) => char.charCodeAt(0));
      const player = new Playback(context, (playing) => {
        if (!playing && !signal.aborted) stop();
      });
      player.enqueue(new Int16Array(bytes.buffer), VOICE_DOWN_SAMPLE_RATE);
      setState("playing");
    } catch (err) {
      if (signal.aborted) return;
      stop();
      setError(err instanceof Error ? err.message : "Could not preview this voice.");
    }
  }

  return (
    <>
      <Button size="sm" onClick={state === "idle" ? play : stop}>
        {state === "idle" ? "Preview" : state === "loading" ? "Cancel preview" : "Stop preview"}
      </Button>
      {error ? (
        <span role="alert" className="basis-full text-micro text-error-ink">
          {error}
        </span>
      ) : null}
    </>
  );
}

export function DirectorVoiceSettings({ spaceId }: { spaceId: string }) {
  const settings = useTool("voice.settings.get", { spaceId });
  return (
    <Group
      title="Voice"
      note="The microphone stays on across pages. Your server processes audio locally. Your Director harness receives the transcript and keeps it in chat."
    >
      <Loaded query={settings} label="Loading voice settings">
        {(data) => {
          const unavailable = localVoiceUnavailable(data);
          if (unavailable) return <p className="text-ui text-ink-muted">{unavailable}</p>;
          const options = localSpeechOptions(data);
          if (!options.length)
            return <p className="text-ui text-ink-muted">The server chooses the local voice.</p>;
          return (
            <SettingsList label="Voice">
              <SettingRow
                label="Local speech engine"
                hint={
                  options.length === 1
                    ? "Only one engine is available on this server."
                    : "Changes apply to the next message or alert, even during a call."
                }
              >
                <LocalSpeechSelect spaceId={spaceId} />
              </SettingRow>
            </SettingsList>
          );
        }}
      </Loaded>
    </Group>
  );
}

// Retained for the dormant Gemini integration. No product route mounts it.
export function GeminiVoiceSettings({ spaceId }: { spaceId: string }) {
  const settings = useTool("voice.settings.get", { spaceId });
  const [choice, setChoice] = useState<Voice>();
  const save = useToolMutation("voice.settings.set", {
    onSuccess: async () => {
      await settings.refetch();
      setChoice(undefined);
    },
  });
  const [editing, setEditing] = useState(false);
  return (
    <Group
      title="Voice"
      note="Gemini Live reads replies aloud. Director still uses your chosen harness and model."
    >
      <Loaded query={settings} label="Loading voice settings">
        {(data) => {
          const gate = data.effective.agent;
          const voice = choice ?? data.settings.geminiVoice;
          return (
            <SettingsList label="Voice">
              <SettingRow
                label="Gemini API key"
                hint={gate.available ? "A key is available to Director." : gate.reason}
              >
                <Button size="sm" onClick={() => setEditing(true)}>
                  Set personal key
                </Button>
              </SettingRow>
              <SettingRow
                label="Voice"
                hint={
                  gate.available
                    ? "Previews use your Gemini key and keep the mic off. Saved changes apply to your next call in any space."
                    : "Saved changes apply to your next call in any space."
                }
              >
                <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
                  <Select
                    label="Gemini voice"
                    className="!bg-sheet sm:!w-32"
                    value={voice}
                    options={data.voices.gemini.map((value) => ({ value, label: value }))}
                    disabled={save.isPending}
                    onValueChange={(value) => setChoice(value as Voice)}
                  />
                  {gate.available ? (
                    <PreviewVoice key={spaceId + voice} spaceId={spaceId} voice={voice} />
                  ) : null}
                  {voice !== data.settings.geminiVoice ? (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={save.isPending}
                      onClick={() => save.mutate({ spaceId, settings: { geminiVoice: voice } })}
                    >
                      Save voice
                    </Button>
                  ) : null}
                </div>
              </SettingRow>
            </SettingsList>
          );
        }}
      </Loaded>
      {save.error ? <Outcome error={save.error} /> : null}
      {editing ? <VoiceKeyDialog spaceId={spaceId} onClose={() => setEditing(false)} /> : null}
    </Group>
  );
}

export function VoiceKeyDialog({
  spaceId,
  onClose,
  onReady,
}: {
  spaceId: string;
  onClose: () => void;
  onReady?: () => void;
}) {
  const api = useApi();
  const settings = useTool("voice.settings.get", { spaceId });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  return (
    <FormDialog
      title="Set up Gemini Live"
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          const value = String(new FormData(e.currentTarget).get("key") ?? "").trim();
          if (!value || /\s/.test(value)) {
            setError("Enter the full API key without spaces.");
            return;
          }
          setSaving(true);
          try {
            await api.callTool(
              "secrets.set",
              {
                name: GEMINI_KEY_SECRET,
                value,
                owner: "person",
                binding: { mode: "broker" },
              },
              { space: spaceId },
            );
            const result = await settings.refetch();
            const gate = result.data?.effective.agent;
            if (!gate?.available) {
              setError(`Key saved. ${gate?.reason ?? "Voice availability could not be checked."}`);
              return;
            }
            onClose();
            onReady?.();
          } catch {
            setError("Could not save your key. Try again.");
          } finally {
            setSaving(false);
          }
        }}
      >
        <p className="text-ui text-ink-muted">
          Use a Gemini API key from Google AI Studio. TurnPanel saves it as your personal secret in Director’s
          space. Saving replaces your previous voice key there.
        </p>
        <label className="flex flex-col gap-2 text-ui">
          Gemini API key
          <input className={field} name="key" type="password" autoComplete="off" required disabled={saving} />
        </label>
        {error ? (
          <p role="alert" className="text-ui text-error-ink">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {onReady ? "Save and talk" : "Save key"}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
