import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, type JobEvent } from "@turnpanel/api";
import * as voiceTools from "@turnpanel/api/tools/voice";
import { VOICE_UP_SAMPLE_RATE } from "@turnpanel/api/voice-live";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Broker } from "../broker/broker.js";
import { ToolRegistry } from "../registry/registry.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { directorOf, FakeFacts, jobToken, MemoryAudit, session } from "../testing/fakes.js";
import { createVoice, installedSpeech, VoiceSettingsStore } from "./index.js";
import { registerVoiceTools } from "./tools.js";

const facts = new FakeFacts()
  .person("usr_sam", "admin")
  .person("usr_priya", "member")
  .person("usr_lee", "admin")
  .director("spc_sam", "usr_sam")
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
  const sentSpoken: { text: string; spoken?: boolean }[] = [];
  const jobWatchers = new Set<(event: JobEvent) => void>();
  const voice = createVoice({
    config: () => loadServerConfig({ platform: "linux", home: "/home/sam", env }),
    hub,
    registry,
    audit,
    cluster,
    credentials: { gemini: () => undefined },

    jobs: {
      send: async (_p, _s, _j, text, opts) => {
        sentToJobs.push(text);
        sentSpoken.push({ text, ...opts });
        return "turn";
      },
      start: async () => "job_new",
      stop: async () => undefined,
      history: async (_p, _s, jobId) => {
        if (jobId === "job_outside") throw new ApiError("forbidden", "Job unavailable");
        return [];
      },
      watch: (_jobId, listener) => {
        jobWatchers.add(listener);
        return () => jobWatchers.delete(listener);
      },
    },
  });
  // The fake ports stand in for the models, so the node counts them as installed.
  vi.spyOn(voice.service, "start").mockImplementation(async (request, sink) => ({
    id: "v_test",
    mode: "agent",
    engine: request.engine ?? "gemini",
    ownsSpokenNote: (id) => id === "msg_current",
    pushAudio: () => sink.transcript("user", "list the files", true),
    control: () => {},
    stop: async () => sink.ended("stopped"),
  }));
  registerVoiceTools(registry, voice.tools);
  let jobSeq = 0;
  const jobSays = (kind: string, data: unknown) => {
    const seq = ++jobSeq;
    for (const w of [...jobWatchers]) w({ kind, data, seq } as JobEvent);
  };
  return { hub, audit, registry, voice, sentToJobs, sentSpoken, jobSays, cluster };
}

const call = (
  t: ReturnType<typeof build>,
  who: typeof sam,
  tool: string,
  input: unknown = {},
  space?: string,
) => t.registry.call({ principal: who, tool, input, space });

describe("the voice tools", () => {
  it("checks the bundled launcher and never probes a custom pipe worker", async () => {
    const worker = join(dir, "worker");
    await writeFile(worker, '#!/bin/sh\n[ "$1" = --check ] && echo soprano\n', { mode: 0o700 });
    expect(installedSpeech(worker, true)).toEqual(["soprano"]);
    expect(installedSpeech(worker, false)).toEqual(["soprano"]);
    await writeFile(worker, "#!/bin/sh\necho soprano trelis\n");
    expect(installedSpeech(worker, true)).toEqual([]);
    await writeFile(worker, "#!/bin/sh\necho unknown\n");
    expect(installedSpeech(worker, true)).toEqual([]);
    await writeFile(worker, "#!/bin/sh\necho soprano; exit 1\n");
    expect(installedSpeech(worker, true)).toEqual([]);
    expect(installedSpeech("off", false)).toEqual([]);
    expect(installedSpeech("relative/run.sh", false)).toEqual([]);
  });

  it("rejects an incomplete explicit launcher but leaves custom run.sh workers unprobed", async () => {
    const worker = join(dir, "run.sh");
    await copyFile(new URL("../../../../scripts/local-voice/run.sh", import.meta.url), worker);
    expect(installedSpeech(worker, false)).toEqual([]);
    await writeFile(join(dir, "platform.sh"), "exit 1");
    await writeFile(worker, "#!/bin/sh\nexit 1\n");
    expect(installedSpeech(worker, false)).toEqual(["soprano"]);
  });

  it("preserves old preferences across a Soprano-only installation", async () => {
    const worker = join(dir, "run.sh");
    await writeFile(worker, "#!/bin/sh\necho soprano\n", { mode: 0o700 });
    const t = build({ TURNPANEL_LOCAL_VOICE_WORKER: worker });
    const saved = {
      voice: { people: { usr_sam: { geminiVoice: "Kore", language: "fr", localSpeech: "trelis" } } },
    };
    t.cluster.run("update workspace set settings = ?", [JSON.stringify(saved)]);
    const secret = vi.spyOn(t.voice.tools.credentials, "gemini");
    expect(await call(t, sam, "voice.settings.get", { spaceId: "spc_sam" })).toMatchObject({
      localAvailable: true,
      effective: { agent: { available: true } },
      voices: { local: ["soprano"], gemini: [] },
      settings: { localSpeech: "soprano", geminiVoice: "Kore", language: "fr" },
    });
    await call(t, sam, "voice.settings.set", { settings: { language: "de" } });
    const row = t.cluster.get<{ settings: string }>("select settings from workspace limit 1");
    expect(JSON.parse(row?.settings ?? "{}").voice.people.usr_sam.localSpeech).toBe("trelis");
    expect(new VoiceSettingsStore(t.cluster).person("usr_sam")).toEqual({
      localSpeech: "soprano",
      language: "de",
      geminiVoice: "Kore",
    });
    await expect(
      call(t, sam, "voice.settings.set", { settings: { localSpeech: "trelis" } }),
    ).rejects.toThrow();
    expect(secret).not.toHaveBeenCalled();
  });

  it("fails closed with voice off, including stale starts and previews", async () => {
    const t = build({ TURNPANEL_LOCAL_VOICE_WORKER: "off" });
    vi.mocked(t.voice.service.start).mockRestore();
    const secret = vi.spyOn(t.voice.tools.credentials, "gemini");
    const open = vi.spyOn(t.voice.tools.gemini, "open");
    expect(await call(t, sam, "voice.settings.get", { spaceId: "spc_sam" })).toMatchObject({
      localAvailable: false,
      effective: { agent: { available: false } },
      voices: { local: [], gemini: [] },
    });
    for (const engine of [undefined, "local", "gemini"]) {
      await expect(
        call(t, sam, "voice.start", { mode: "agent", engine, jobId: "job_sam" }, "spc_sam"),
      ).rejects.toMatchObject({ code: "unavailable" });
    }
    await expect(call(t, sam, "voice.preview", { geminiVoice: "Kore" }, "spc_sam")).rejects.toThrow();
    expect(secret).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("revokes a service result awaiting registration through voice.defaults.set", async () => {
    const t = build();
    const start = () => call(t, sam, "voice.start", { mode: "agent" }, "spc_alpha");
    const set = (agent: boolean) => call(t, sam, "voice.defaults.set", { modes: { agent } });
    await start();
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stop = vi.fn(async () => {});
    const service = vi.mocked(t.voice.service.start);
    const create = service.getMockImplementation();
    if (!create) throw new Error("Expected the stub voice service.");
    service.mockImplementationOnce(async (request, sink) => {
      const session = await create(request, sink);
      ready.resolve();
      await release.promise;
      return { ...session, id: "v_late", stop };
    });
    const pending = start();
    await ready.promise;
    await set(false);
    expect(t.voice.sessions.activeCount()).toBe(0);
    expect(t.audit.actions()).toContain("voice.session_ended");
    await set(true);
    release.resolve();
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect(stop).toHaveBeenCalledOnce();
    expect(t.voice.sessions.activeCount()).toBe(0);
    await t.voice.stop();
  });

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

  it("persists the local engine separately from Gemini and other people", async () => {
    const t = build({ TURNPANEL_LOCAL_VOICE_WORKER: process.execPath });
    await call(t, sam, "voice.settings.set", { settings: { localSpeech: "soprano" } });
    await call(t, sam, "voice.settings.set", { settings: { geminiVoice: "Kore" } });
    expect(await call(t, sam, "voice.settings.get")).toMatchObject({
      settings: { localSpeech: "soprano", geminiVoice: "Kore" },
    });
    expect(await call(t, _priya, "voice.settings.get")).toMatchObject({
      settings: { localSpeech: "soprano" },
    });
    await expect(
      call(t, sam, "voice.settings.set", { settings: { localSpeech: "unknown" } }),
    ).rejects.toThrow();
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

it("holds a hands-free local conversation with the job, behind the session gate", async () => {
  vi.useRealTimers();
  const worker = join(dir, "worker");
  // Stands in for the speech models: every recording says the same thing, every line is two samples.
  await writeFile(
    worker,
    `#!/bin/sh
[ "$1" = soprano ] || exit 1
while read -r line; do
  id=$(printf '%s' "$line" | sed 's/^{"id":\\([0-9]*\\).*/\\1/')
  case "$line" in
    *'"cancel"'*) ;;
    *'"pcm"'*) echo "{\\"id\\":$id,\\"done\\":true,\\"text\\":\\"Do not deploy.\\"}" ;;
    *'"model":"soprano"'*) echo "{\\"id\\":$id,\\"audio\\":\\"AwAEAA==\\",\\"sampleRate\\":24000,\\"format\\":\\"s16le-mono\\"}"; echo "{\\"id\\":$id,\\"done\\":true}" ;;
    *) exit 1 ;;
  esac
done
`,
    { mode: 0o700 },
  );
  const t = build({ TURNPANEL_LOCAL_VOICE_WORKER: worker });
  vi.mocked(t.voice.service.start).mockRestore();
  const legacy = { voice: { people: { usr_sam: { localSpeech: "trelis" } } } };
  t.cluster.run("update workspace set settings = ?", [JSON.stringify(legacy)]);
  const start = (jobId: string | undefined = "job_1") =>
    t.voice.sessions.start(sam, "spc_alpha", { mode: "agent", engine: "local", jobId });
  try {
    expect(await call(t, sam, "voice.settings.get")).toMatchObject({ localAvailable: true });
    // There is nobody to talk to without a job.
    await expect(
      call(t, sam, "voice.start", { mode: "agent", engine: "local" }, "spc_alpha"),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(start("job_outside")).rejects.toMatchObject({ code: "forbidden" });
    const started = (await start()) as { sessionId: string; topic: `voice:${string}`; engine: string };
    expect(started.engine).toBe("local");
    const events: unknown[] = [];
    t.hub.subscribe(started.topic, (event) => events.push(event));
    const id = started.sessionId;
    expect(() => t.voice.stream.authorise(_priya, id)).toThrow();
    t.voice.stream.authorise(sam, id);

    // A second of speech, then the pause that ends it. Nobody presses anything.
    let seq = 0;
    const say = (pcm: Int16Array) =>
      t.voice.stream.audio(sam, id, { pcm, seq: ++seq, sampleRate: 16000, sub: "s" });
    // A changing vowel envelope and second harmonic distinguish speech from a ringing tone.
    say(
      Int16Array.from({ length: 16000 }, (_, i) =>
        Math.round(
          6000 * (0.7 + 0.3 * Math.sin(i * 0.002)) * (Math.sin(i * 0.075) + 0.3 * Math.sin(i * 0.15)),
        ),
      ),
    );
    say(new Int16Array(16000));
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        type: "transcript",
        role: "user",
        text: "Do not deploy.",
        final: true,
      }),
    );
    // The words reach the job as a spoken message from the person.
    await vi.waitFor(() => expect(t.sentSpoken).toEqual([{ text: "Do not deploy.", spoken: true }]));
    await vi.waitFor(() => expect(events).toContainEqual({ type: "state", state: "thinking" }));

    // What the job writes is what is said, without its markup.
    t.jobSays("message.assistant", { messageId: "m1", text: "Nothing was **deployed**. [quiet]" });
    await vi.waitFor(() =>
      expect(events).toContainEqual({
        type: "transcript",
        role: "assistant",
        text: "Nothing was deployed.",
        final: true,
      }),
    );
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ voiceAudio: true, pcm: new Int16Array([3, 4]), sampleRate: 24000 }),
      ),
    );
    expect(events).toContainEqual({ type: "state", state: "speaking" });
    t.jobSays("turn.ended", { outcome: "done" });
    await vi.waitFor(() =>
      expect(events.filter((e) => (e as { type?: string }).type === "state").at(-1)).toEqual({
        type: "state",
        state: "listening",
      }),
    );

    // Once its reasoning has closed, the first sentence plays before the final message and isn't repeated.
    const before = events.length;
    t.jobSays("message.delta", { messageId: "status", text: "<think>Private.</think>The build passed. Two" });
    const spoken = () => events.filter((e) => (e as { role?: string }).role === "assistant");
    expect(spoken().at(-1)).toMatchObject({ text: "The build passed." });
    await vi.waitFor(() =>
      expect(events.slice(before)).toContainEqual(
        expect.objectContaining({ voiceAudio: true, pcm: new Int16Array([3, 4]), sampleRate: 24000 }),
      ),
    );
    t.jobSays("message.assistant", { messageId: "status", text: "The build passed. Two jobs remain." });
    expect(spoken().slice(1)).toEqual([
      expect.objectContaining({ text: "The build passed." }),
      expect.objectContaining({ text: "Two jobs remain." }),
    ]);

    // Interrupt silences the voice and leaves the job alone.
    t.jobSays("message.assistant", { messageId: "m2", text: "One more thing." });
    t.voice.stream.input(sam, id, { type: "barge_in" });
    await vi.waitFor(() => expect(events).toContainEqual({ type: "flush" }));
    expect(t.sentToJobs).toEqual(["Do not deploy."]);

    t.voice.settings.setModes({ agent: false });
    await expect(start()).rejects.toMatchObject({ code: "forbidden" });
    expect(await call(t, sam, "voice.settings.get")).toMatchObject({ localAvailable: false });
  } finally {
    await t.voice.stop();
    t.cluster.close();
  }
});

it("authorizes Director stop only for the owner's active local session, job, space and spoken note", async () => {
  const t = build();
  const start = () =>
    call(
      t,
      sam,
      "voice.start",
      { mode: "agent", engine: "local", director: true, jobId: "job_sam" },
      "spc_sam",
    );
  await start();
  const director = directorOf("usr_sam", "spc_sam", "job_sam");
  const note = { spokenNoteId: "msg_current" };
  for (const [who, input] of [
    [director, { sessionId: "v_test" }],
    [director, { spokenNoteId: "msg_obsolete" }],
    [directorOf("usr_lee", "spc_sam", "job_sam"), note],
    [directorOf("usr_sam", "spc_else", "job_sam"), note],
    [directorOf("usr_sam", "spc_sam", "job_else"), note],
    [sam, note],
    [jobToken("usr_sam", "spc_sam", "job_sam"), note],
  ] as const) {
    await expect(call(t, who, "voice.stop", input)).rejects.toThrow();
    expect(t.voice.sessions.activeCount()).toBe(1);
  }
  await expect(call(t, director, "voice.stop", note)).resolves.toEqual({ ok: true });
  expect(t.voice.sessions.activeCount()).toBe(0);
  await expect(call(t, director, "voice.stop", note)).rejects.toThrow();
  await call(t, sam, "voice.start", { mode: "agent" }, "spc_alpha");
  await expect(call(t, director, "voice.stop", note)).rejects.toThrow();
  expect(t.voice.sessions.activeCount()).toBe(1);
  await t.voice.stop();
});
