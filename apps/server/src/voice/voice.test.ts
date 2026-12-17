import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as voiceTools from "@turnpanel/api/tools/voice";
import { VOICE_UP_SAMPLE_RATE } from "@turnpanel/api/voice-live";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { createVoice } from "./index.js";
import { registerVoiceTools } from "./tools.js";

const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .space("spc_alpha")
  .member("usr_sam", "spc_alpha", "admin")
  .member("usr_priya", "spc_alpha", "member");
const sam = session("usr_sam");
const _priya = session("usr_priya");

let dir: string;
beforeEach(async () => {
  vi.useFakeTimers();
  dir = await mkdtemp(join(tmpdir(), "voice-int-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function build(env: Record<string, string> = {}) {
  const hub = new Hub();
  const audit = new MemoryAudit();
  const broker = new Broker(facts);
  const registry = new ToolRegistry(
    broker,
    audit,
    Object.values(voiceTools).filter((v) => typeof v === "object" && v !== null && "exposure" in v) as never,
  );
  const cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into workspace (id, name, created_at) values ('wsp_1', 'Example', '2026-10-25T00:00:00Z')",
  );
  const sentToJobs: string[] = [];
  const voice = createVoice({
    config: () => loadServerConfig({ platform: "linux", home: "/home/sam", env }),
    hub,
    registry,
    audit,
    cluster,
    credentials: { gemini: () => undefined },

    jobs: {
      send: async (_p, _s, _j, text) => {
        sentToJobs.push(text);
        return "turn";
      },
      start: async () => "job_new",
      stop: async () => undefined,
      history: async () => [],
      watch: () => () => undefined,
    },
  });
  // The fake ports stand in for the models, so the node counts them as installed.
  vi.spyOn(voice.service, "start").mockImplementation(async (_request, sink) => ({
    id: "v_test",
    mode: "agent",
    engine: "gemini",
    pushAudio: () => sink.transcript("user", "list the files", true),
    control: () => {},
    stop: async () => sink.ended("stopped"),
  }));
  registerVoiceTools(registry, voice.tools);
  return { hub, audit, registry, voice, sentToJobs, cluster };
}

const call = (
  t: ReturnType<typeof build>,
  who: typeof sam,
  tool: string,
  input: unknown = {},
  space?: string,
) => t.registry.call({ principal: who, tool, input, space });

describe("the voice tools", () => {
  it("starts a session, hands back its topic and audio formats, and stops it", async () => {
    const t = build();
    const started = (await call(t, sam, "voice.start", { mode: "agent" }, "spc_alpha")) as {
      sessionId: string;
      topic: string;
      uplink: { sampleRate: number };
    };
    expect(started.topic).toBe(`voice:${started.sessionId}`);
    expect(started.uplink.sampleRate).toBe(VOICE_UP_SAMPLE_RATE);
    expect(t.audit.actions()).toContain("voice.session_started");
    await call(t, sam, "voice.stop", { sessionId: started.sessionId });
    expect(t.audit.actions()).toContain("voice.session_ended");
    // Stopping twice is not an error.
    await expect(call(t, sam, "voice.stop", { sessionId: started.sessionId })).resolves.toEqual({ ok: true });
  });

  it("needs a space, and is for people at a screen, not for jobs", async () => {
    const t = build();
    await expect(call(t, sam, "voice.start", { mode: "agent" })).rejects.toMatchObject({
      code: expect.any(String),
    });
    await expect(
      call(t, jobToken("usr_sam", "spc_alpha"), "voice.start", { mode: "agent" }, "spc_alpha"),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("rejects removed local modes and no longer registers model management", async () => {
    const t = build();
    for (const mode of ["local", "dictation"]) {
      await expect(call(t, sam, "voice.start", { mode }, "spc_alpha")).rejects.toThrow();
    }
    await expect(call(t, sam, "voice.models.manage", { action: "download" })).rejects.toThrow();
    const view = (await call(t, sam, "voice.settings.get")) as voiceTools.VoiceSettingsView;
    expect(view.modes).toEqual({ agent: true });
    expect(view).not.toHaveProperty("models");
  });
});

it("keeps local speech behind the session gate and separate from job delivery", async () => {
  vi.useRealTimers();
  const worker = join(dir, "worker");
  await writeFile(
    worker,
    `#!/bin/sh
while read -r line; do
  case "$line" in
    *pcm*) echo '{"done":true,"text":"Do not deploy."}' ;;
    *) echo '{"audio":"AQACAA=="}'; echo '{"done":true}' ;;
  esac
done
`,
    { mode: 0o700 },
  );
  const t = build({ TURNPANEL_LOCAL_VOICE_WORKER: worker });
  vi.mocked(t.voice.service.start).mockRestore();
  const start = () => call(t, sam, "voice.start", { mode: "agent", engine: "local" }, "spc_alpha");
  try {
    expect(await call(t, sam, "voice.settings.get")).toMatchObject({ localAvailable: true });
    const started = (await start()) as { sessionId: string; topic: `voice:${string}`; engine: string };
    expect(started.engine).toBe("local");
    const events: unknown[] = [];
    t.hub.subscribe(started.topic, (event) => events.push(event));
    const id = started.sessionId;
    expect(() => t.voice.stream.authorise(_priya, id)).toThrow();
    t.voice.stream.authorise(sam, id);
    t.voice.stream.audio(sam, id, { pcm: new Int16Array(4000), seq: 1, sampleRate: 16000, sub: "s" });
    t.voice.stream.input(sam, id, { type: "commit" });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        type: "transcript",
        role: "user",
        text: "Do not deploy.",
        final: true,
      }),
    );
    t.voice.stream.input(sam, id, { type: "local_speak", text: "Ready", voice: "male" });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ voiceAudio: true, pcm: new Int16Array([1, 2]), sampleRate: 24000 }),
      ),
    );
    expect(t.sentToJobs).toEqual([]);
    t.voice.settings.setModes({ agent: false });
    await expect(start()).rejects.toMatchObject({ code: "forbidden" });
    expect(await call(t, sam, "voice.settings.get")).not.toHaveProperty("localAvailable");
  } finally {
    await t.voice.stop();
    t.cluster.close();
  }
});
