/** Visual review fixture: Director's voice pill in each state, with fictional words and no microphone. */
import "../src/index.css";
import "@fontsource/bricolage-grotesque/600.css";
import "@fontsource/instrument-sans/400.css";
import "@fontsource/instrument-sans/500.css";
import { QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient } from "../src/api/hooks";
import { DirectorVoiceControls, LiveVoicePill } from "../src/director/VoicePill";
import type { VoiceClient, VoiceSnapshot } from "../src/voice/client";
import { LocalSpeechSelect } from "../src/voice/LocalSpeechSelect";

document.documentElement.dataset.theme =
  new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark";
// Every pill starts at the corner of its own cell.
localStorage.setItem("turnpanel.director.voice.position.v1", JSON.stringify({ x: 12, y: 12 }));

const client = {
  onLevel: (listen: (level: number) => void) => {
    listen(0.12);
    return () => {};
  },
  setMuted() {},
  setSpeakerMuted() {},
  interrupt() {},
  stop: async () => {},
} as unknown as VoiceClient;

const snapshot = (patch: Partial<VoiceSnapshot>): VoiceSnapshot => ({
  phase: "live",
  state: "listening",
  partial: null,
  lines: [],
  muted: false,
  playing: false,
  recording: true,
  error: null,
  endedReason: null,
  ...patch,
});

const lines = [
  { role: "user" as const, text: "What is still open on the garden shop launch?" },
  { role: "assistant" as const, text: "Two things: the price list review and the photo order from Mira." },
];

/** A transform makes the cell the containing block, so each fixed pill stays inside its own cell. */
function Cell({ name, tall, children }: { name: string; tall?: boolean; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2" data-cell={name}>
      <h2 className="text-micro font-medium text-ink-muted">{name}</h2>
      <div
        className={`relative rounded-md bg-frame ${tall ? "h-[480px]" : "h-[132px]"}`}
        style={{ transform: "translateZ(0)" }}
      >
        {children}
      </div>
    </section>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Missing fixture root");
const api = {
  callTool: async () => ({ settings: { localSpeech: "trelis" }, voices: { local: ["trelis", "soprano"] } }),
} as unknown as ApiClient;
const query = createQueryClient(() => {});
const long = new URLSearchParams(location.search).has("long");
function Reader() {
  const [speakerMuted, setSpeakerMuted] = useState(false);
  return (
    <QueryClientProvider client={query}>
      <ApiProvider client={api}>
        <main className="min-h-screen bg-frame text-ink">
          <LiveVoicePill
            client={{ ...client, setSpeakerMuted } as unknown as VoiceClient}
            snapshot={snapshot({
              speakerMuted,
              replies: [
                {
                  messageId: "a",
                  text: long
                    ? "The garden shop will open on Saturday. ".repeat(42)
                    : "I’ll check the garden shop launch.",
                },
                { messageId: "b", text: "The price list is ready. Mira will send the photos on Friday." },
              ],
            })}
            controls={
              <>
                <LocalSpeechSelect spaceId="spc_garden" />
                <DirectorVoiceControls alerts toggle={() => {}} review="/inbox" navigate={() => {}} />
              </>
            }
          />
        </main>
      </ApiProvider>
    </QueryClientProvider>
  );
}
createRoot(root).render(
  new URLSearchParams(location.search).has("reader") ? (
    <Reader />
  ) : (
    <main className="grid min-h-screen grid-cols-[repeat(auto-fill,minmax(min(100%,364px),1fr))] content-start gap-5 bg-sheet p-0 sm:p-6 text-ink">
      <Cell name="Live · connecting">
        <LiveVoicePill
          client={client}
          snapshot={snapshot({ phase: "starting", state: "starting", recording: false })}
        />
      </Cell>
      <Cell name="Live · listening">
        <LiveVoicePill client={client} snapshot={snapshot({})} />
      </Cell>
      <Cell name="Live · working">
        <LiveVoicePill client={client} snapshot={snapshot({ state: "thinking", lines: lines.slice(0, 1) })} />
      </Cell>
      <Cell tall name="Live · speaking">
        <LiveVoicePill
          client={client}
          snapshot={snapshot({ playing: true, lines })}
          controls={<DirectorVoiceControls alerts toggle={() => {}} review="/inbox" navigate={() => {}} />}
        />
      </Cell>
      <Cell name="Live · muted, with an error">
        <LiveVoicePill
          client={client}
          snapshot={snapshot({ muted: true, error: "The connection dropped for a moment. Say that again." })}
        />
      </Cell>
    </main>
  ),
);
