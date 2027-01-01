/** Production Director and conversation, with a fictional API and no external services. */
import { QueryClientProvider } from "@tanstack/react-query";
import { ApiError, type DirectorStatus, type DirectorWorkItem, type JobEvent } from "@turnpanel/api";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Outlet, Route, Routes } from "react-router";
import type { ApiClient } from "../src/api/client";
import { ApiProvider, createQueryClient, StreamProvider } from "../src/api/hooks";
import { StreamClient } from "../src/api/stream";
import { TipProvider } from "../src/design/tip";
import { DirectorPage } from "../src/director/DirectorPage";
import { useDirector, useDirectorLive } from "../src/director/useDirector";
import { MotionProvider } from "../src/motion";
import { makeJob, makeSpace, owner } from "../src/testing/fixtures";
import { DirectorVoice } from "../src/voice/DirectorVoice";
import "../src/index.css";

const space = makeSpace({ id: "spc_director", name: "Director", kind: "director", role: "admin" });
const job = makeJob({ id: "job_director", title: "Director chat", spaceId: space.id, harness: "codex" });
const status: DirectorStatus = {
  available: true,
  enabled: true,
  setUp: true,
  name: "Director",
  state: "idle",
  spaceId: space.id,
  jobId: job.id,
  harness: "codex",
  model: "example-model",
  modelOptions: {},
  permissionMode: "ask",
  budget: { capUsd: null, spentUsd: 0, periodStart: "2026-12-01T00:00:00Z" },
  heartbeatMinutes: 60,
  answerAfterMinutes: null,
  attention: 0,
};
const runningJob: DirectorWorkItem = {
  jobId: "job_orchard",
  spaceId: "spc_garden",
  spaceName: "Garden Studio",
  title: "Review the orchard irrigation plan",
  status: "running",
  harness: "codex",
  model: null,
  background: false,
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
  waiting: [],
  lastMessage: null,
};
const modelLabel = new URLSearchParams(location.search).has("routing")
  ? "GPT-5"
  : "Orchard Research Assistant with Extended Context";
const events: JobEvent[] = [];
function event<K extends JobEvent["kind"]>(kind: K, data: Extract<JobEvent, { kind: K }>["data"]) {
  const seq = events.length + 1;
  events.push({
    kind,
    data,
    seq,
    id: `evt_${seq}`,
    jobId: job.id,
    spaceId: space.id,
    turnId: "turn_orchard",
    at: seq < 8 ? "2026-12-01T09:00:00Z" : "2026-12-01T09:15:30Z",
  } as JobEvent);
}
const routing = new URLSearchParams(location.search).get("routing");
if (routing) {
  const reply = (id: string, text: string) => event("message.assistant", { messageId: id, text });
  const ask = (id: string, text: string) => event("message.user", { messageId: id, text, attachments: [] });
  reply(
    "welcome",
    "Welcome! Garden Studio is ready, and you’re signed in to **Codex**.\n\nWhich agents should I prefer for different tasks? You could say “Use Codex for coding and a local model for summaries,” or keep the defaults.",
  );
  if (routing !== "welcome") {
    ask(
      "prefs",
      "Prefer Claude Code with Sonnet for reviews, Codex with GPT-5 for coding, and Pi with local Qwen for summaries.",
    );
    reply(
      "saved",
      "Saved your preferences. **Claude Code needs a sign-in** before I can use Sonnet. Sign in from Profile → Accounts and let me know when you’re ready.",
    );
    ask("review", "Review the irrigation controller now. I’ll sign in later.");
    reply(
      "fallback",
      "I started the review in Garden Studio with **Codex · GPT-5** because Claude Code is signed out. Sonnet stays first for future reviews.",
    );
  }
} else {
  event("turn.started", { by: { type: "person", id: owner.id }, messageId: "u1" });
  event("message.user", { messageId: "u1", text: "How is the orchard plan going?", attachments: [] });
  event("system.note", {
    noteId: "note_orchard",
    kind: "director.events",
    summary: "The orchard irrigation review requested approval in the Garden Studio",
    agentText: "Fictional orchard update",
  });
  event("message.assistant", {
    messageId: "a1",
    text: "The orchard plan is ready for review.\n\n- Check the spacing between trees.\n- Review the irrigation schedule.\n\n**The first planting window opens in spring.**",
  });
  event("notice", {
    level: "info",
    code: "compaction_started",
    text: "Compacting the conversation to free up context.",
  });
  event("notice", { level: "info", code: "compaction", text: "The conversation was compacted." });
  event("usage", { outputTokens: 5881, costUsd: 0.0123 });
  event("turn.ended", { outcome: "done" });
}
const harness = {
  installed: true,
  capabilities: { anyModel: false },
  loginFlow: "none",
  logins: [],
  permissionModes: [],
};
let toolReads = 0;
const voiceStarts: object[] = [];
Object.assign(window, { voiceStarts });
const client = {
  async callTool(name: string, input: object) {
    toolReads++;
    switch (name) {
      case "people.me":
        return { person: owner, caller: "session" };
      case "director.get":
        return { ...status };
      case "director.settings.set":
        Object.assign(status, input);
        return { ...status };
      case "spaces.get":
        return space;
      case "jobs.get":
        return { job, events: [...events] };
      case "jobs.feedback":
        return {};
      case "canvas.get":
        return { canvas: null };
      case "director.work":
        return {
          items:
            routing === "welcome"
              ? []
              : [
                  routing
                    ? {
                        ...runningJob,
                        title: "Review the irrigation controller",
                        model: "GPT-5",
                        updatedAt: "2026-12-01T09:00:00Z",
                      }
                    : runningJob,
                ],
        };
      case "director.overview":
        return { spaces: [] };
      case "preferences.get":
        return { walkthroughVersion: 999 };
      case "voice.settings.get":
        return {
          modes: { agent: true },
          localAvailable: true,
          effective: { agent: { available: true } },
          voices: { local: ["soprano"], gemini: [] },
        };
      case "voice.start":
        // Refusing here keeps the smoke away from any microphone: the client asks for one only after this answers.
        voiceStarts.push(input);
        throw new ApiError("unavailable", "The fixture has no speech worker.");
      case "harnesses.list":
        return {
          items: [
            { ...harness, id: "codex", label: "Codex" },
            { ...harness, id: "other", label: "Other harness" },
          ],
        };
      case "harnesses.models":
        return {
          items: [
            { id: "example-model", label: modelLabel, options: [] },
            { id: "short-model", label: "Orchard Mini", options: [] },
          ],
          defaultModel: "example-model",
        };
      default:
        return { items: [] };
    }
  },
  async getJson() {
    throw new ApiError("not_found", "Fixture has no JSON endpoints");
  },
} as unknown as ApiClient;

const query = createQueryClient(() => {});
const root = document.getElementById("root");
if (!root) throw new Error("Missing smoke root");
document.documentElement.dataset.theme = new URLSearchParams(location.search).get("theme") ?? "dark";
const benchmark = new URLSearchParams(location.search).has("benchmark");
const scene = (
  <MotionProvider>
    <ApiProvider client={client}>
      <QueryClientProvider client={query}>
        {benchmark && <ShellReaders />}
        <TipProvider>
          <MemoryRouter initialEntries={["/director"]}>
            <div className="signed-in-shell fixed inset-0 flex flex-col responsive-frame">
              <header className="title-bar flex h-12 shrink-0 items-center px-4">Director</header>
              <DirectorVoice admin>
                <Routes>
                  <Route element={<Outlet context={{ spaces: [] }} />}>
                    <Route path="/director/*" element={<DirectorPage />} />
                  </Route>
                </Routes>
              </DirectorVoice>
            </div>
          </MemoryRouter>
        </TipProvider>
      </QueryClientProvider>
    </ApiProvider>
  </MotionProvider>
);

// Model the shell's status readers alongside the real Director page.
function ShellReaders() {
  useDirectorLive(owner.id);
  useDirector();
  useDirector();
  return null;
}

const app = createRoot(root);
if (benchmark) {
  const handlers = new Map<(event: unknown) => void, string>();
  const stream = new StreamClient();
  stream.open = () => ({ id: "presence", input() {}, sendBinary() {}, close() {} });
  stream.subscribe = (topic, _after, handle) => {
    handlers.set(handle, topic);
    return () => handlers.delete(handle);
  };
  const emit = (topic: string, value: unknown) => {
    for (const [handle, key] of handlers) if (topic === key) handle(value);
  };
  let seq = events.length;
  Object.assign(window, {
    benchmark: {
      counts: () => ({ toolReads, subscriptions: handlers.size }),
      job(kind: string, data: unknown) {
        seq++;
        emit(`job:${job.id}`, {
          id: `evt_${seq}`,
          jobId: job.id,
          spaceId: space.id,
          turnId: "turn_live",
          seq,
          at: new Date().toISOString(),
          kind,
          data,
        });
      },
      change: () => emit(`director:${owner.id}`, { type: "director.changed" }),
      unmount: () => app.unmount(),
    },
  });
  app.render(<StreamProvider client={stream}>{scene}</StreamProvider>);
} else app.render(scene);
