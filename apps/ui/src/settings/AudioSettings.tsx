import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../design/button";
import { Callout, Group, Select, SettingRow, SettingsList } from "../design/kit";
import {
  type AudioDeviceKind,
  type AudioDeviceOption,
  listAudioDevices,
  loadPreferredDeviceId,
  resolvePreferredDeviceId,
  SYSTEM_DEFAULT_DEVICE_ID,
  savePreferredDeviceId,
  supportsOutputDeviceSelection,
} from "../voice/audio-devices";
import { MicLevelProbe, playTestTone } from "../voice/audio-preview";

/**
 * The microphone and speaker voice mode uses (v1's Settings > Audio). The choice is this browser's own. Browsers
 * blank every device name until the microphone is allowed, so "Test mic" doubles as the permission prompt.
 */
export function AudioSettings() {
  const [inputs, setInputs] = useState<AudioDeviceOption[]>([]);
  const [outputs, setOutputs] = useState<AudioDeviceOption[]>([]);
  const [labelled, setLabelled] = useState(true);
  const [loaded, setLoaded] = useState(false);
  // The stored picks stay even while a device is unplugged, so it resumes its role when it returns.
  const [inputId, setInputId] = useState(() => loadPreferredDeviceId("input"));
  const [outputId, setOutputId] = useState(() => loadPreferredDeviceId("output"));
  const [level, setLevel] = useState(0);
  const [testingMic, setTestingMic] = useState(false);
  const [tonePlaying, setTonePlaying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const probe = useRef<MicLevelProbe | null>(null);

  const canEnumerate = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.enumerateDevices);
  const canPickOutput = supportsOutputDeviceSelection();
  const activeInput = resolvePreferredDeviceId(inputId, inputs);
  const activeOutput = resolvePreferredDeviceId(outputId, outputs);

  const refresh = useCallback(() => {
    void listAudioDevices()
      .then((d) => {
        setInputs(d.inputs);
        setOutputs(d.outputs);
        setLabelled(d.labelled);
      })
      .catch(() => undefined)
      .finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    refresh();
    const media = navigator.mediaDevices;
    media?.addEventListener?.("devicechange", refresh);
    return () => media?.removeEventListener?.("devicechange", refresh);
  }, [refresh]);

  // Never leave the microphone open behind a page the person has left.
  useEffect(
    () => () => {
      void probe.current?.stop();
      probe.current = null;
    },
    [],
  );

  const choose = (kind: AudioDeviceKind, deviceId: string) => {
    setError(null);
    savePreferredDeviceId(kind, deviceId);
    if (kind === "output") return setOutputId(deviceId);
    setInputId(deviceId);
    if (probe.current?.active) {
      // The meter should follow the microphone just picked.
      probe.current.start(deviceId, setLevel).catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setTestingMic(false);
        setLevel(0);
      });
    }
  };

  const toggleMicTest = async () => {
    setError(null);
    const p = probe.current ?? new MicLevelProbe();
    probe.current = p;
    if (testingMic) {
      await p.stop();
      setTestingMic(false);
      setLevel(0);
      return;
    }
    try {
      await p.start(activeInput, setLevel);
      setTestingMic(true);
      refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const testTone = async () => {
    setError(null);
    setTonePlaying(true);
    try {
      await playTestTone(activeOutput);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setTonePlaying(false);
    }
  };

  if (!canEnumerate) {
    return (
      <Group title="Audio">
        <Callout tone="info">
          This browser won't list audio devices on an insecure page. Open TurnPanel over https or on this
          computer, then reload.
        </Callout>
      </Group>
    );
  }

  const options = (list: AudioDeviceOption[]) => [
    { value: SYSTEM_DEFAULT_DEVICE_ID, label: "System default" },
    ...list.map((d) => ({ value: d.deviceId, label: d.label })),
  ];

  return (
    <Group
      title="Audio"
      note="Which microphone voice mode listens to and which speaker it answers through. This applies to this browser only."
    >
      <SettingsList label="Audio devices">
        <SettingRow
          label="Microphone"
          hint={
            testingMic
              ? "Speak, and the bar should move."
              : inputs.length > 0 && activeInput !== inputId
                ? "Your saved microphone isn't connected. The system default is used until it is back."
                : undefined
          }
        >
          <Select
            label="Microphone"
            value={activeInput}
            options={options(inputs)}
            onValueChange={(v) => choose("input", v)}
          />
          <div
            role="presentation"
            className="hidden h-2 w-20 overflow-hidden rounded-full bg-well sm:block"
            title="Input level"
          >
            <div
              className="h-full rounded-full bg-splash transition-[width] duration-75"
              style={{ width: `${Math.round(level * 100)}%` }}
            />
          </div>
          <Button size="sm" disabled={!loaded} onClick={() => void toggleMicTest()}>
            {testingMic ? "Stop test" : "Test mic"}
          </Button>
        </SettingRow>
        <SettingRow
          label="Speaker"
          hint={
            !canPickOutput
              ? "This browser always plays through the system output."
              : outputs.length > 0 && activeOutput !== outputId
                ? "Your saved speaker isn't connected. The system default is used until it is back."
                : undefined
          }
        >
          <Select
            label="Speaker"
            value={activeOutput}
            options={options(outputs)}
            disabled={!canPickOutput}
            onValueChange={(v) => choose("output", v)}
          />
          <Button size="sm" disabled={tonePlaying || !loaded} onClick={() => void testTone()}>
            {tonePlaying ? "Playing" : "Play test tone"}
          </Button>
        </SettingRow>
      </SettingsList>
      {loaded && inputs.length === 0 && outputs.length === 0 ? (
        <p className="text-micro text-ink-muted">
          No audio devices found. Connect a microphone or speakers and the list refreshes on its own.
        </p>
      ) : !labelled ? (
        <p className="text-micro text-ink-muted">
          Device names appear once microphone access is allowed. Press Test mic to allow it.
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="font-mono text-micro text-error-ink">
          {error}
        </p>
      ) : null}
    </Group>
  );
}
