import { XMarkIcon } from "@heroicons/react/24/outline";
import type { VoiceState } from "@turnpanel/api/voice-live";
import { useEffect, useRef, useState } from "react";
import { useTool } from "../api/hooks";
import { Button, IconButton } from "../design/button";
import { ConsentSheet } from "./ConsentSheet";
import type { VoiceClient, VoiceSnapshot } from "./client";
import { useDirectorVoice } from "./DirectorVoice";
import { hasConsent, rememberConsent, useVoiceClient } from "./hooks";

const STATE_LABEL: Record<VoiceState, string> = {
  starting: "Connecting",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  ended: "Ended",
};

/** The orb: a dot that swells while it speaks and breathes while it thinks. Real state only, no decoration. */
function Orb({ state }: { state: VoiceState }) {
  const tone =
    state === "speaking"
      ? "bg-splash scale-110"
      : state === "thinking"
        ? "bg-primary thinking-dot"
        : state === "listening"
          ? "bg-splash/70"
          : "bg-well";
  return (
    <span
      aria-hidden
      className={`size-8 shrink-0 rounded-full transition-[transform,background-color] duration-[240ms] ${tone}`}
    />
  );
}

/**
 * A voice conversation with one job. The hook holds the single client; the page puts `start` where it likes
 * (a header button) and `live` beside the conversation while a session runs.
 */
export function useVoiceSession(spaceId: string, jobId: string, paused = false) {
  const globalVoice = useDirectorVoice();
  const { client, snapshot } = useVoiceClient();
  const settings = useTool("voice.settings.get", { spaceId }, { staleTime: 30_000 });
  const [asking, setAsking] = useState(false);

  const mode = "agent" as const;
  const gate = settings.data?.effective[mode];
  const blocked = gate && !gate.available ? gate.reason : null;
  // An admin switched voice off for the organization: there is nothing to start, so no control is offered.
  const off = settings.data?.modes?.[mode] === false;
  const active = snapshot.phase === "live" || snapshot.phase === "starting";

  useEffect(() => {
    if (paused) {
      setAsking(false);
      void client.stop();
    }
  }, [client, paused]);
  const begin = () => {
    if (!paused) void client.start({ mode, spaceId, jobId });
  };
  const press = () => {
    if (!hasConsent(mode)) setAsking(true);
    else begin();
  };
  return {
    active: active || globalVoice.active,
    ...(globalVoice.start ? { localAvailable: true, startLocal: globalVoice.start } : {}),
    gate,
    blocked,
    off,
    label: "Talk to the voice agent",
    start: press,
    error: active ? null : snapshot.error,
    consent: (
      <ConsentSheet
        kind={mode}
        open={asking}
        onOpenChange={setAsking}
        onAccept={() => {
          rememberConsent(mode);
          setAsking(false);
          begin();
        }}
      />
    ),
    live: active ? <VoiceLive client={client} snapshot={snapshot} /> : null,
    /** The running session itself, for a page that draws it its own way (Director's pill). */
    ...(active ? { session: { client, snapshot } } : {}),
  };
}

function VoiceLive({ client, snapshot }: { client: VoiceClient; snapshot: VoiceSnapshot }) {
  const shown = snapshot.lines.slice(-4);
  const state = snapshot.playing ? "speaking" : snapshot.state;
  const transcript = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = transcript.current;
    if (el && (snapshot.partial || snapshot.lines.length)) el.scrollTop = el.scrollHeight;
  }, [snapshot.partial, snapshot.lines]);
  return (
    <section aria-label="Voice session" className="flex flex-col gap-2 rounded-lg bg-well px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Orb state={state} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-ui font-medium text-ink">{STATE_LABEL[state]}</span>
          <span className="flex items-center gap-1.5 text-micro text-ink-muted">
            {snapshot.recording ? (
              <>
                <span
                  role="status"
                  aria-label="Recording"
                  className="size-2 rounded-full bg-error thinking-dot"
                />
                {snapshot.muted ? "Microphone muted" : snapshot.playing ? "Mic paused" : "Microphone on"}
              </>
            ) : (
              "Microphone off"
            )}
          </span>
        </div>
        {snapshot.playing ? (
          <Button variant="tonal" size="sm" onClick={() => client.interrupt()}>
            Interrupt
          </Button>
        ) : null}
        <Button
          variant="neutral"
          size="sm"
          onClick={() => client.setMuted(!snapshot.muted)}
          aria-pressed={snapshot.muted}
        >
          {snapshot.muted ? "Unmute" : "Mute"}
        </Button>
        <IconButton label="End the voice session" onClick={() => void client.stop()}>
          <XMarkIcon className="size-5" />
        </IconButton>
      </div>
      <ol
        ref={transcript}
        className="flex max-h-[15vh] flex-col gap-1 overflow-y-auto text-body [overflow-wrap:anywhere]"
        aria-live="polite"
      >
        {shown.map((line, i) => (
          <li
            key={`${i}-${line.text.slice(0, 12)}`}
            className={line.role === "user" ? "text-ink" : "text-ink-muted"}
          >
            {line.text}
          </li>
        ))}
        {snapshot.partial ? <li className="text-ink-subtle">{snapshot.partial.text}</li> : null}
      </ol>
      {snapshot.error ? (
        <p role="alert" className="text-ui text-error-ink">
          {snapshot.error}
        </p>
      ) : null}
    </section>
  );
}
