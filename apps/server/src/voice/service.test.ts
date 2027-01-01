import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { JobEvent } from "@turnpanel/api";
import { VOICE_UP_SAMPLE_RATE, type VoiceEvent } from "@turnpanel/api/voice-live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpEventMapper } from "../harnesses/acp/map-updates.js";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { directorOf, MemoryAudit, session as principalOf } from "../testing/fakes.js";
import type { JobPort } from "./job-port.js";
import { LocalEngine } from "./local-engine.js";
import { VoiceServiceImpl } from "./service.js";
import { IDLE_END_MS, RECONNECT_GRACE_MS, VoiceSessions } from "./sessions.js";
import { type VoiceCredentials, VoiceSettingsStore } from "./settings.js";
import { voiceLog } from "./trace.js";
import type { EngineHost, EngineInit, EngineSession, VoiceEngine } from "./types.js";

const sam = principalOf("usr_sam");
const priya = principalOf("usr_priya");

/** A job layer that records what is sent and lets the test play the job's side through the hub. */
class FakeJobs implements JobPort {
  sent: { jobId: string; text: string }[] = [];
  started: string[] = [];
  stopped: string[] = [];
  delivered: "turn" | "steer" | "queued" = "turn";
  private seq = 0;
  constructor(private readonly hub: Hub) {}
  async send(_p: unknown, _s: string, jobId: string, text: string, _opts?: Parameters<JobPort["send"]>[4]) {
    this.sent.push({ jobId, text });
    return this.delivered;
  }
  async start(_p: unknown, _s: string, text: string) {
    this.started.push(text);
    return "job_new";
  }
  async stop(_p: unknown, _s: string, jobId: string) {
    this.stopped.push(jobId);
  }
  async history() {
    return [];
  }
  watch(jobId: string, listener: (e: JobEvent) => void) {
    return this.hub.subscribe(`job:${jobId}`, (e) => listener(e as JobEvent));
  }
  /** The job says something. */
  emit(jobId: string, kind: string, data: Record<string, unknown>) {
    this.hub.publish(`job:${jobId}`, {
      id: `evt_${this.seq}`,
      jobId,
      spaceId: "spc_alpha",
      turnId: "turn_1",
      seq: ++this.seq,
      at: "2026-10-25T10:00:00Z",
      kind,
      data,
    });
  }
}

class StubGemini implements VoiceEngine {
  readonly id = "gemini" as const;
  host: EngineHost | undefined;
  init: EngineInit | undefined;
  opened: Promise<void> | undefined;
  closed = false;
  constructor(private readonly gate: ReturnType<VoiceEngine["availability"]> = { available: true }) {}
  availability() {
    return this.gate;
  }
  async open(init: EngineInit, host: EngineHost): Promise<EngineSession> {
    this.host = host;
    this.init = init;
    return {
      pushAudio: () => undefined,
      speak: () => undefined,
      interrupt: () => undefined,
      commit: () => undefined,
      setMuted: () => undefined,
      turnEnded: () => undefined,
      close: async () => {
        this.closed = true;
      },
    };
  }
}

function build(
  opts: {
    gemini?: StubGemini;
    streaming?: boolean;
    real?: VoiceEngine;
    log?: ReturnType<typeof voiceLog>;
  } = {},
) {
  const hub = new Hub();
  const cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into workspace (id, name, created_at) values ('wsp_1', 'Example', '2026-10-25T00:00:00Z')",
  );
  const settings = new VoiceSettingsStore(cluster);
  const gemini = opts.gemini ?? new StubGemini();
  const jobs = new FakeJobs(hub);
  const credentials: VoiceCredentials = { gemini: () => ({ key: "key-for-tests", source: "space" }) };
  const director = { available: true, enabled: true, state: "idle", spaceId: "spc_alpha", jobId: "job_1" };
  const registry = {
    call: async () => director,
  } as unknown as import("../registry/registry.js").ToolRegistry;
  const say = vi.fn();
  const part = vi.fn();
  const supersede = vi.fn();
  const interrupt = vi.fn();
  const local: VoiceEngine = {
    id: "local",
    availability: () => ({ available: true }),
    open: async (init, host) => ({
      ...(await gemini.open(init, host)),
      ...(opts.streaming ? { speakPart: part, supersede, interrupt } : {}),
      speak: (text, model) => {
        say(text, model);
        host.sink.transcript("assistant", text, true);
      },
    }),
  };
  const service = new VoiceServiceImpl({
    gemini,
    settings,
    credentials,
    jobs,
    hub,
    registry,
    local: opts.real ?? local,
    log: opts.log,
  });
  const audit = new MemoryAudit();
  let now = 1_000_000;
  const sessions = new VoiceSessions({ service, hub, audit, now: () => now, watch: false });
  const events: Record<string, (VoiceEvent | { voiceAudio: true; pcm: Int16Array; sampleRate: number })[]> =
    {};
  /** Listen to a session's topic the way a connected client would. */
  const listen = (topic: string) => {
    events[topic] = [];
    return hub.subscribe(topic as `voice:${string}`, (e) => events[topic]?.push(e as VoiceEvent));
  };
  return {
    hub,
    say,
    part,
    supersede,
    interrupt,
    settings,
    jobs,
    gemini,
    sessions,
    audit,
    events,
    listen,
    director,
    registry,
    advance: (ms: number) => (now += ms),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the voice agent", () => {
  it("opens Gemini with the person's key and voice, and runs its requests in the job", async () => {
    const gemini = new StubGemini();
    const t = build({ gemini });
    t.settings.setPerson("usr_sam", { geminiVoice: "Kore" });
    const started = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    expect(started.engine).toBe("gemini");
    expect(gemini.init).toMatchObject({
      geminiKey: "key-for-tests",
      geminiVoice: "Kore",
      spaceId: "spc_alpha",
    });

    const notes: string[] = [];
    const answer = gemini.host?.delegate(
      "Draft the release notes",
      (n) => notes.push(n),
      new AbortController().signal,
    ) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    // With no job in the session, one is started for the request.
    expect(t.jobs.started).toEqual(["Draft the release notes"]);
    t.jobs.emit("job_new", "tool.started", {
      callId: "c1",
      name: "read",
      title: "Reading CHANGELOG.md",
      category: "read",
      input: {},
    });
    t.jobs.emit("job_new", "message.assistant", {
      messageId: "msg_1",
      text: "Here are the **notes**: see `CHANGELOG.md`.",
    });
    t.jobs.emit("job_new", "turn.ended", { outcome: "done" });
    await expect(answer).resolves.toBe("Here are the notes: see CHANGELOG.md.");
    expect(notes).toEqual(["Reading CHANGELOG.md"]);
  });

  it("sends into the job the session was opened on, waits out a queued turn, and stops the turn when told to", async () => {
    const gemini = new StubGemini();
    const t = build({ gemini });
    t.jobs.delivered = "queued";
    await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent", jobId: "job_1" });
    const abort = new AbortController();
    const answer = gemini.host?.delegate("Then deploy", () => undefined, abort.signal) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    expect(t.jobs.sent).toEqual([{ jobId: "job_1", text: "Then deploy" }]);
    // The turn that was already running ends first: that is not the answer.
    t.jobs.emit("job_1", "message.assistant", { messageId: "msg_0", text: "Earlier reply." });
    t.jobs.emit("job_1", "turn.ended", { outcome: "done" });
    t.jobs.emit("job_1", "message.assistant", { messageId: "msg_1", text: "Deployed." });
    t.jobs.emit("job_1", "turn.ended", { outcome: "done" });
    await expect(answer).resolves.toBe("Deployed.");

    const second = gemini.host?.delegate("Something else", () => undefined, abort.signal) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    abort.abort();
    await second;
    expect(t.jobs.stopped).toEqual(["job_1"]);
  });

  it("reports a failed turn and an approval that needs the screen", async () => {
    const gemini = new StubGemini();
    const t = build({ gemini });
    await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent", jobId: "job_1" });
    const failed = gemini.host?.delegate(
      "Break it",
      () => undefined,
      new AbortController().signal,
    ) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    t.jobs.emit("job_1", "error", { code: "boom", message: "The build failed.", retryable: false });
    t.jobs.emit("job_1", "turn.ended", { outcome: "failed" });
    await expect(failed).resolves.toContain("The build failed.");

    const asking = gemini.host?.delegate(
      "Delete it",
      () => undefined,
      new AbortController().signal,
    ) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    t.jobs.emit("job_1", "approval.requested", {
      approvalId: "apr_1",
      title: "Run rm -r build",
      detail: "",
      options: [],
    });
    t.jobs.emit("job_1", "turn.ended", { outcome: "done" });
    await expect(asking).resolves.toContain("waiting for an approval on screen");
  });

  it("refuses in air-gapped mode, with what to do", async () => {
    const air = new StubGemini({
      available: false,
      reason: "An air-gapped organization can't reach Gemini. Use local voice instead.",
    });
    await expect(
      build({ gemini: air }).sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" }),
    ).rejects.toThrow("Use local voice");
  });
});

describe("organization voice policy", () => {
  const request = { mode: "agent", jobId: "job_1", director: true } as const;

  it("cancels startup during job access checks before opening the worker", async () => {
    const t = build();
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<never[]>();
    vi.spyOn(t.jobs, "history").mockImplementationOnce(() => {
      checking.resolve();
      return resume.promise;
    });
    const pending = t.sessions.start(sam, "spc_alpha", request);
    await checking.promise;
    t.settings.setModes({ agent: false });
    await t.sessions.stopActive();
    resume.resolve([]);
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect(t.gemini.host).toBeUndefined();
  });

  it("closes a late worker without registering listeners even after re-enable", async () => {
    const t = build();
    const opening = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const open = t.gemini.open.bind(t.gemini);
    const close = vi.fn(async () => {});
    vi.spyOn(t.gemini, "open").mockImplementationOnce(async (init, host) => {
      const worker = await open(init, host);
      opening.resolve();
      await resume.promise;
      return { ...worker, close };
    });
    const pending = t.sessions.start(sam, "spc_alpha", request);
    await opening.promise;
    t.settings.setModes({ agent: false });
    await t.sessions.stopActive();
    t.settings.setModes({ agent: true });
    const fresh = await t.sessions.start(sam, "spc_alpha", request);
    resume.resolve();
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect(close).toHaveBeenCalledOnce();
    expect(t.sessions.owns(fresh.sessionId, "usr_sam")).toBe(true);
    expect(t.audit.actions()).toEqual(["voice.session_started"]);
    await t.sessions.stopActive();
    expect(t.hub.subscriberCount("director:usr_sam")).toBe(0);
    expect(t.hub.subscriberCount("workspace:notifications")).toBe(0);
    expect(t.hub.subscriberCount("job:job_1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a start revoked while the replaced worker is closing", async () => {
    const t = build();
    const closing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const open = t.gemini.open.bind(t.gemini);
    vi.spyOn(t.gemini, "open").mockImplementationOnce(async (init, host) => ({
      ...(await open(init, host)),
      close: () => {
        closing.resolve();
        return release.promise;
      },
    }));
    await t.sessions.start(sam, "spc_alpha", request);
    const pending = t.sessions.start(sam, "spc_alpha", request);
    await closing.promise;
    t.settings.setModes({ agent: false });
    await t.sessions.stopActive();
    release.resolve();
    await expect(pending).rejects.toMatchObject({ code: "forbidden" });
    expect(t.sessions.activeCount()).toBe(0);
  });

  it("ends live voice once and drops late engine output", async () => {
    const t = build();
    const fresh = await t.sessions.start(sam, "spc_alpha", request);
    t.listen(fresh.topic);
    t.settings.setModes({ agent: false });
    await t.sessions.stopActive();
    t.gemini.host?.sink.transcript("assistant", "late", true);
    t.gemini.host?.sink.audio(new Int16Array(1), 24000);
    expect(t.events[fresh.topic]).toEqual([{ type: "ended", reason: "stopped" }]);
    expect(t.gemini.closed).toBe(true);
    expect(t.sessions.activeCount()).toBe(0);
    expect(t.hub.subscriberCount("director:usr_sam")).toBe(0);
    expect(t.hub.subscriberCount("workspace:notifications")).toBe(0);
    expect(t.hub.subscriberCount("job:job_1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["history", "open"])("rejects a start when Director is paused during %s", async (phase) => {
    const t = build();
    if (phase === "history")
      vi.spyOn(t.jobs, "history").mockImplementationOnce(async () => {
        t.director.state = "paused";
        return [];
      });
    else {
      const open = t.gemini.open.bind(t.gemini);
      vi.spyOn(t.gemini, "open").mockImplementationOnce(async (init, host) => {
        const worker = await open(init, host);
        t.director.state = "paused";
        return worker;
      });
    }
    await expect(t.sessions.start(sam, "spc_alpha", request)).rejects.toMatchObject({ code: "forbidden" });
    expect(t.gemini.closed).toBe(true);
    expect(t.audit.actions()).toEqual([]);
    expect(t.sessions.activeCount()).toBe(0);
    expect(t.hub.subscriberCount("director:usr_sam")).toBe(0);
    expect(t.hub.subscriberCount("job:job_1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not register a session whose engine gave up while opening", async () => {
    const t = build();
    const open = t.gemini.open.bind(t.gemini);
    vi.spyOn(t.gemini, "open").mockImplementationOnce(async (init, host) => {
      const worker = await open(init, host);
      host.sink.ended("error");
      return worker;
    });
    await expect(t.sessions.start(sam, "spc_alpha", request)).rejects.toMatchObject({ code: "unavailable" });
    expect(t.sessions.activeCount()).toBe(0);
    expect(t.audit.actions()).toEqual([]);
  });

  // Revoke at every step between the last access check and the session's registration, and just past it.
  it.each(
    (["organization", "director"] as const).flatMap((by) =>
      Array.from({ length: 16 }, (_, step) => [by, step] as const),
    ),
  )("leaves nothing live when the %s revokes voice %i steps after the final check", async (by, step) => {
    const t = build();
    const revoke = async () => {
      if (by === "organization") {
        t.settings.setModes({ agent: false });
        await t.sessions.stopActive();
      } else {
        t.director.state = "paused";
        t.hub.publish("director:usr_sam", {});
      }
    };
    let checks = 0;
    let revoked: Promise<void> | undefined;
    t.registry.call = vi.fn(async () => {
      // The second check is the last one before registration. It still sees an allowed Director.
      if (++checks === 2)
        revoked = (async () => {
          for (let i = 0; i < step; i++) await Promise.resolve();
          await revoke();
        })();
      return { ...t.director };
    }) as never;
    const outcome = await t.sessions.start(sam, "spc_alpha", request).then(
      (started) => started.sessionId,
      (error) => error,
    );
    await revoked;
    await vi.advanceTimersByTimeAsync(1);
    expect(checks).toBeGreaterThanOrEqual(2);
    if (typeof outcome === "string") expect(t.sessions.owns(outcome, "usr_sam")).toBe(false);
    else expect(outcome).toMatchObject({ code: expect.stringMatching(/^(forbidden|unavailable)$/) });
    expect(t.sessions.activeCount()).toBe(0);
    expect(t.gemini.closed).toBe(true);
    // Either it never started, or its start and end are both on record.
    expect([[], ["voice.session_started", "voice.session_ended"]]).toContainEqual(t.audit.actions());
    expect(t.hub.subscriberCount("director:usr_sam")).toBe(0);
    expect(t.hub.subscriberCount("workspace:notifications")).toBe(0);
    expect(t.hub.subscriberCount("job:job_1")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honours the admin switch", async () => {
    const t = build();
    t.settings.setModes({ agent: false });
    await expect(t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" })).rejects.toThrow(
      "turned off",
    );
  });
});

describe("sessions", () => {
  it("records the start and the end in the audit log, with the length of the session", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", {
      engine: "gemini",
      mode: "agent",
      jobId: "job_1",
    });
    t.advance(65_000);
    await t.sessions.stop(started.sessionId, "usr_sam");
    expect(t.audit.actions()).toEqual(["voice.session_started", "voice.session_ended"]);
    expect(t.audit.events[0]).toMatchObject({
      actor: { id: "usr_sam" },
      context: { space: "spc_alpha", job: "job_1" },
      details: { mode: "agent", engine: "gemini" },
    });
    expect(t.audit.events[1]?.details).toMatchObject({
      mode: "agent",
      reason: "stopped",
      durationSeconds: 65,
    });
    expect(JSON.stringify(t.audit.events)).not.toContain("run the tests");
  });

  it("gives a person one live session: starting another ends the first", async () => {
    const t = build();
    const first = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    t.listen(first.topic);
    const second = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    expect(t.sessions.owns(first.sessionId, "usr_sam")).toBe(false);
    expect(t.sessions.owns(second.sessionId, "usr_sam")).toBe(true);
    expect(t.events[first.topic]).toContainEqual({ type: "ended", reason: "replaced" });
    expect(t.sessions.activeCount()).toBe(1);
  });

  it("lets only the owner use a session", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    expect(t.sessions.owns(started.sessionId, "usr_priya")).toBe(false);
    await t.sessions.stop(started.sessionId, "usr_priya");
    expect(t.sessions.owns(started.sessionId, "usr_sam")).toBe(true);
    t.sessions.pushAudio(started.sessionId, "usr_priya", {
      pcm: new Int16Array(1600),
      sampleRate: VOICE_UP_SAMPLE_RATE,
    });
    expect(priya.personId).toBe("usr_priya");
  });

  it("refuses audio at the wrong rate rather than mishearing it", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    t.listen(started.topic);
    t.sessions.pushAudio(started.sessionId, "usr_sam", { pcm: new Int16Array(1600), sampleRate: 48_000 });
    expect(t.events[started.topic]?.[0]).toMatchObject({ type: "error", code: "bad_audio" });
  });

  it.each(["open", "subscribe"])("surfaces worker failure once before %s completes", async (phase) => {
    const t = build();
    const open = t.gemini.open.bind(t.gemini);
    t.gemini.open = async (init, host) => {
      if (phase === "open") host.sink.error("worker_failed", "Worker stopped.");
      return open(init, host);
    };
    const started = await t.sessions.start(sam, "spc_alpha", {
      mode: "agent",
      engine: "local",
      jobId: "job_1",
    });
    if (phase === "subscribe") t.gemini.host?.sink.error("worker_failed", "Worker stopped.");
    t.listen(started.topic);
    t.sessions.subscribed(started.sessionId);
    t.sessions.subscribed(started.sessionId);
    expect(t.events[started.topic]).toEqual([
      { type: "error", code: "worker_failed", message: "Worker stopped." },
    ]);
    await t.sessions.stopAll();
  });

  it.each(["exit 0", "exit 1", "kill -9 $$"])(
    "reports a real worker that ends before it is ready once: %s",
    async (how) => {
      vi.useRealTimers();
      const dir = await mkdtemp(join(tmpdir(), "voice-worker-"));
      const worker = join(dir, "worker");
      await writeFile(worker, `#!/bin/sh\necho private-detail >&2\n${how}\n`, { mode: 0o700 });
      const engine = new LocalEngine(worker);
      const t = build({ real: engine });
      try {
        const started = await t.sessions.start(sam, "spc_alpha", {
          mode: "agent",
          engine: "local",
          director: true,
          jobId: "job_1",
        });
        const live = (t.sessions as unknown as { live: Map<string, { lastState?: VoiceEvent }> }).live;
        await vi.waitFor(() => expect(live.get(started.sessionId)?.lastState?.type).toBe("error"));
        t.listen(started.topic);
        t.sessions.subscribed(started.sessionId);
        t.sessions.subscribed(started.sessionId);
        // One sanitized error, and never the "listening" a ready session begins with.
        expect(t.events[started.topic]).toEqual([
          {
            type: "error",
            code: "worker_failed",
            message: "Local speech stopped. Check the worker installation.",
          },
        ]);
      } finally {
        await t.sessions.stopAll();
        engine.shutdown();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("tells a client that just subscribed where the session is", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    t.listen(started.topic);
    t.sessions.subscribed(started.sessionId);
    expect(t.events[started.topic]).toEqual([{ type: "state", state: "listening" }]);
  });

  it("ends a session nobody is listening to after the reconnect grace, and one that went quiet", async () => {
    const t = build();
    const gone = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    t.sessions.sweep();
    t.advance(RECONNECT_GRACE_MS - 1);
    t.sessions.sweep();
    expect(t.sessions.owns(gone.sessionId, "usr_sam")).toBe(true);
    t.advance(2);
    t.sessions.sweep();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sessions.owns(gone.sessionId, "usr_sam")).toBe(false);
    expect(t.audit.events.at(-1)?.details).toMatchObject({ reason: "disconnected" });

    const quiet = await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    t.listen(quiet.topic);
    t.advance(IDLE_END_MS + 1);
    t.sessions.sweep();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.audit.events.at(-1)?.details).toMatchObject({ reason: "idle" });
  });

  it("stops everything on shutdown", async () => {
    const t = build();
    await t.sessions.start(sam, "spc_alpha", { engine: "gemini", mode: "agent" });
    await t.sessions.stopAll();
    expect(t.sessions.activeCount()).toBe(0);
  });
});

describe("settings", () => {
  it("keeps voice preferences separate by person", () => {
    const t = build();
    expect(t.settings.person("usr_sam")).toEqual({
      geminiVoice: "Puck",
      language: "en",
      localSpeech: "soprano",
    });
    t.settings.setPerson("usr_sam", { geminiVoice: "Kore" });
    expect(t.settings.person("usr_sam").geminiVoice).toBe("Kore");
    expect(t.settings.person("usr_priya").geminiVoice).toBe("Puck");
    expect(t.settings.modes()).toEqual({ agent: true });
  });
});

it("keeps only the bound Director live through silence and speaks just the spoken turn", async () => {
  const t = build();
  const request = { mode: "agent", jobId: "job_1", director: true } as const;
  const started = await t.sessions.start(sam, "spc_alpha", request);
  const off = t.listen(started.topic);
  await expect(t.sessions.start(sam, "spc_alpha", { ...request, jobId: "job_2" })).rejects.toMatchObject({
    code: "forbidden",
  });
  t.advance(2 * IDLE_END_MS);
  t.sessions.sweep();
  expect(t.sessions.owns(started.sessionId, "usr_sam")).toBe(true);
  const emit = (kind: string, data: Record<string, unknown>) => t.jobs.emit("job_1", kind, data);
  emit("message.assistant", { messageId: "msg_bg", text: "Background work." });
  emit("system.note", { kind: "voice.spoken" });
  const message = { messageId: "msg_reply", text: "The build passed." };
  emit("message.delta", message);
  emit("message.assistant", message);
  emit("message.assistant", message);
  emit("turn.ended", {});
  expect(t.events[started.topic]?.filter((e) => "type" in e && e.type === "transcript")).toEqual([
    expect.objectContaining({ text: message.text }),
  ]);
  t.director.state = "paused";
  t.hub.publish("director:usr_sam", {});
  await vi.advanceTimersByTimeAsync(1);
  expect(t.sessions.activeCount()).toBe(0);
  off();
});

it("captures the visible job before recognition and rechecks access before sending", async () => {
  const t = build();
  const session = await t.sessions.start(sam, "spc_alpha", {
    mode: "agent",
    engine: "local",
    jobId: "job_1",
    director: true,
  });
  const view = { spaceId: "spc_other", jobId: "job_other" };
  const send = vi.spyOn(t.jobs, "send");
  t.sessions.control(session.sessionId, "usr_sam", { type: "view", view });
  const host = t.gemini.host;
  const visible = host?.capture?.();
  t.sessions.control(session.sessionId, "usr_sam", { type: "view", view: null });
  await host?.heard("How is this job?", visible);
  expect(send).toHaveBeenLastCalledWith(
    sam,
    "spc_alpha",
    "job_1",
    "How is this job?",
    expect.objectContaining({ spoken: true, voiceView: view }),
  );
  vi.spyOn(t.jobs, "history").mockRejectedValueOnce(new Error("Access revoked"));
  await host?.heard("And now?", visible);
  expect(send).toHaveBeenLastCalledWith(
    sam,
    "spc_alpha",
    "job_1",
    "And now?",
    expect.objectContaining({ spoken: true, voiceView: undefined }),
  );
  await t.sessions.stopAll();
});

it("speaks one Soprano acknowledgement before tools and skips it for a quick answer", async () => {
  const model = "soprano";
  const t = build({ streaming: true });
  await t.sessions.start(sam, "spc_alpha", {
    mode: "agent",
    engine: "local",
    jobId: "job_1",
    director: true,
  });
  const emit = (kind: string, data: Record<string, unknown>) => t.jobs.emit("job_1", kind, data);
  emit("system.note", { kind: "voice.spoken" });
  const ack = { messageId: "progress", text: "I'll check the build." };
  emit("message.delta", ack);
  expect(t.part).not.toHaveBeenCalled();
  // The ACP and Pi mappers finish a message before they announce its tool call.
  emit("message.assistant", ack);
  const lines = () => [
    ...t.say.mock.calls,
    ...t.part.mock.calls.filter(([, text]) => text).map(([, text, , spoke]) => [text, spoke]),
  ];
  expect(lines()).toEqual([[ack.text, model]]);
  emit("tool.started", { callId: "lookup" });
  emit("message.delta", { messageId: "answer", text: "I'll check " });
  emit("message.assistant", { messageId: "answer", text: `${ack.text} The build passed.` });
  expect(lines()).toEqual([
    [ack.text, model],
    ["The build passed.", model],
  ]);
  emit("turn.ended", {});
  emit("system.note", { kind: "voice.spoken" });
  emit("message.assistant", { messageId: "quick", text: "Yes." });
  expect(lines().slice(2)).toEqual([["Yes.", model]]);
});

it("feeds Soprano a Director reply word by word once its opening reasoning has closed", async () => {
  const t = build({ streaming: true });
  t.settings.setPerson("usr_sam", { localSpeech: "soprano" });
  await t.sessions.start(sam, "spc_alpha", {
    mode: "agent",
    engine: "local",
    jobId: "job_1",
    director: true,
  });
  const emit = (kind: string, data: Record<string, unknown>) => t.jobs.emit("job_1", kind, data);
  emit("system.note", { kind: "voice.spoken" });
  emit("message.delta", { messageId: "status", text: "<think>Private plan." });
  expect(t.part).not.toHaveBeenCalled();
  emit("message.delta", { messageId: "status", text: "</think>I checked the staging " });
  emit("message.delta", { messageId: "status", text: "deploy, and everything " });
  emit("message.delta", { messageId: "status", text: "looks healthy. Two " });
  // Words leave before their sentence ends. The line stays open, so the worker cuts it into sentences.
  expect(t.part.mock.calls).toEqual([
    ["status", "I checked the staging", false, "soprano"],
    ["status", "deploy, and everything", false, "soprano"],
    ["status", "looks healthy. Two", false, "soprano"],
  ]);
  emit("message.assistant", {
    messageId: "status",
    text: "I checked the staging deploy, and everything looks healthy. Two jobs remain.",
  });
  // The finished message adds only the words not yet sent.
  expect(t.part).toHaveBeenLastCalledWith("status", "jobs remain.", true, "soprano");
  expect(t.part).toHaveBeenCalledTimes(4);
  expect(t.say).not.toHaveBeenCalled();
});

it("speaks an ordinary session's Soprano reply a sentence at a time", async () => {
  const t = build({ streaming: true });
  t.settings.setPerson("usr_sam", { localSpeech: "soprano" });
  await t.sessions.start(sam, "spc_alpha", { mode: "agent", engine: "local", jobId: "job_1" });
  t.jobs.emit("job_1", "message.delta", {
    messageId: "status",
    text: "<think>Private.</think>The build passed. Two",
  });
  expect(t.say.mock.calls).toEqual([["The build passed.", "soprano"]]);
  expect(t.part).not.toHaveBeenCalled();
});

const voiceRoot = fileURLToPath(new URL("../../../../scripts/local-voice/", import.meta.url));
it.skipIf(!existsSync(`${voiceRoot}weights/onnx/soprano_decoder.onnx`))(
  "captures a real Director acknowledgement, reply and cancellation silently in order",
  async () => {
    vi.useRealTimers();
    const engine = new LocalEngine(`${voiceRoot}run.sh`);
    const dir = await mkdtemp(join(tmpdir(), "voice-silent-"));
    const log = voiceLog(dir);
    const t = build({ real: engine, log });
    t.settings.setPerson("usr_sam", { localSpeech: "soprano" });
    const { topic, sessionId } = await t.sessions.start(sam, "spc_alpha", {
      mode: "agent",
      engine: "local",
      director: true,
      jobId: "job_1",
    });
    const frames: Int16Array[] = [];
    const heard: string[] = [];
    let speaking = false;
    let first = 0;
    const off = t.hub.subscribe(topic as `voice:${string}`, (raw) => {
      const e = raw as VoiceEvent | { voiceAudio: true; pcm: Int16Array; sampleRate: number };
      if ("voiceAudio" in e) {
        first ||= Date.now();
        expect(e.sampleRate).toBe(24000);
        frames.push(e.pcm);
      } else if (e.type === "state") speaking = e.state === "speaking";
      else if (e.type === "transcript" && e.role === "user") heard.push(e.text);
    });
    const emit = (kind: string, data: Record<string, unknown>) => t.jobs.emit("job_1", kind, data);
    const delta = (messageId: string, text: string) => emit("message.delta", { messageId, text });
    const wait = async (f: () => boolean) =>
      vi.waitFor(() => expect(f()).toBe(true), { timeout: 20000, interval: 10 });
    const recognize = async () => {
      const samples = Int16Array.from(frames.flatMap((f) => Array.from(f)));
      frames.length = 0;
      const pcm = Int16Array.from(
        { length: Math.floor((samples.length * 2) / 3) },
        (_, i) => samples[Math.floor(i * 1.5)] ?? 0,
      );
      const count = heard.length;
      t.sessions.pushAudio(sessionId, "usr_sam", { sampleRate: 16000, pcm });
      const end = Date.now();
      t.sessions.pushAudio(sessionId, "usr_sam", { sampleRate: 16000, pcm: new Int16Array(16000) });
      await wait(() => heard.length > count);
      return end;
    };
    try {
      emit("system.note", { kind: "voice.spoken" });
      emit("message.assistant", { messageId: "warm", text: "Please check the build." });
      await wait(() => frames.length > 0 && !speaking);
      emit("turn.ended", {});

      const end = await recognize();
      first = 0;
      const sent = Date.now();
      emit("system.note", { kind: "voice.spoken" });
      delta("ack", "I will ch");
      delta("ack", "eck the build");
      emit("message.assistant", { messageId: "ack", text: "I will check the build" });
      emit("tool.started", { callId: "check" });
      await wait(() => first > 0);
      console.info("silent timings ms", { gateAndAsr: sent - end, finalToAudio: first - sent });
      for (const piece of ["The bu", "ild pass", "ed. Two jo", "bs are ", "still running."])
        delta("answer", piece);
      emit("message.assistant", {
        messageId: "answer",
        text: "The build passed. Two jobs are still running.",
      });
      emit("turn.ended", {});
      await wait(() => !speaking);
      await recognize();
      expect(
        heard
          .at(-1)
          ?.toLowerCase()
          .replace(/[^a-z ]/g, ""),
      ).toBe("i will check the build the build passed two jobs are still running");
      emit("system.note", { kind: "voice.spoken" });
      delta(
        "last",
        "<think>Done.</think>I checked the staging deploy and everything looks healthy. Another ",
      );
      await wait(() => frames.length > 0);
      t.sessions.control(sessionId, "usr_sam", { type: "barge_in" });
      const n = frames.length;
      emit("message.assistant", { messageId: "later", text: "This should remain silent." });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(frames.length).toBe(n);
      emit("turn.ended", {});
      frames.length = 0;
      // One uninterrupted microphone request close to the gate's 35 second limit.
      emit("system.note", { kind: "voice.spoken" });
      const paragraphs = [
        "Please check the build and tell me how many jobs are still running. I would also like to know if anything needs my attention.",
        "After that, open the report and read the summary. Leave the details on the screen so I can look at them later.",
        "The weather is clear today and the train leaves at noon. I will be away from my desk for a while.",
        "Before I go, check the calendar and tell me when the next meeting starts. Then give me a short update about the release.",
      ];
      for (const [i, text] of paragraphs.entries())
        emit("message.assistant", { messageId: `long${i}`, text });
      emit("turn.ended", {});
      await wait(() => frames.length > 0 && !speaking);
      const seconds = frames.reduce((sum, f) => sum + f.length, 0) / 24000;
      expect(seconds).toBeGreaterThan(20);
      expect(seconds).toBeLessThan(35);
      const longEnd = await recognize();
      console.info("long request ASR ms", Date.now() - longEnd, "seconds", seconds);
      expect(heard.at(-1)?.toLowerCase()).toContain("check the build");
      expect(heard.at(-1)?.toLowerCase()).toContain("away from my desk for a while");
      expect(heard.at(-1)?.toLowerCase()).toContain("release");
    } finally {
      off();
      await t.sessions.stopAll();
      engine.shutdown();
      await once(log.close(), "close");
      const data = await readFile(join(dir, "voice-debug.jsonl"), "utf8");
      await rm(dir, { recursive: true, force: true });
      expect(data).not.toContain("check the build");
      expect(data).toContain("peakRssKiB");
      const drops = data
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((r) => r.stage === "chunk.drop" && r.reason !== "cancel");
      expect(drops).toEqual([]);
    }
  },
  60000,
);

async function directorStream() {
  const t = build({ streaming: true });
  t.settings.setPerson("usr_sam", { localSpeech: "soprano" });
  const session = await t.sessions.start(sam, "spc_alpha", {
    mode: "agent",
    engine: "local",
    director: true,
    jobId: "job_1",
  });
  const emit = (kind: string, data: Record<string, unknown>) => t.jobs.emit("job_1", kind, data);
  emit("system.note", { kind: "voice.spoken", messageId: "person1" });
  const words = () =>
    t.part.mock.calls
      .map((c) => c[1])
      .filter(Boolean)
      .join(" ");
  return { ...t, session, emit, words };
}
it("sends only visible final text to speakPart, including prompt-opened reasoning", async () => {
  const { emit, words } = await directorStream();
  emit("message.assistant", { messageId: "a", text: "Private.</think>First <hidden>secret</hidden>answer." });
  emit("message.assistant", { messageId: "b", text: "<think:opensource>Secret.</think>Next.<thi" });
  emit("message.assistant", { messageId: "c", text: "<think>Never finished." });
  expect(words()).toBe("First answer. Next.");
});

it("never speaks a prefix that a later closing tag turns into reasoning", async () => {
  const { emit, words } = await directorStream();
  const mapper = new AcpEventMapper({ newId: () => "a" });
  mapper.beginTurn("turn_1");
  const chunk = (text: string) => {
    const drafts = mapper.map({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    for (const draft of drafts) if (draft.kind === "message.delta") emit(draft.kind, draft.data);
  };
  // Until the first tag arrives this is indistinguishable from a direct reply.
  chunk("Checking now.");
  chunk(" Unfinished</thi");
  await vi.advanceTimersByTimeAsync(5000);
  expect(words()).toBe("");
  // The tag proves what was hidden. Only the answer after it can stream.
  chunk("nk>All clear.");
  expect(words()).toBe("All clear.");
  emit("message.assistant", { messageId: "a", text: "All clear." });
  expect(words()).toBe("All clear.");
});

it.each([
  ["a plain sentence", ["Private plan. "], "</think>Done."],
  ["a lone angle bracket", ["Private plan.<"], "/think>Done."],
  ["a split closing tag", ["Private plan.</thi"], "nk>Done."],
  ["a hidden span", ["Private <hidden>x</hidden>plan. "], "</think>Done."],
  ["an opener after plain text", ["Private plan. <think>More. "], "</think>Done."],
  ["an unfinished opener", ["Private plan. <thi"], "nk>More.</think></think>Done."],
])("keeps %s silent across tool, message and turn boundaries", async (_name, pieces, rest) => {
  for (const edge of ["tool", "message", "turn"]) {
    const { emit, words, part, say, sessions } = await directorStream();
    for (const text of pieces) emit("message.delta", { messageId: "a", text });
    if (edge === "tool") emit("tool.started", { category: "read" });
    if (edge === "message") emit("message.delta", { messageId: "b", text: "Next" });
    if (edge === "turn") emit("turn.ended", {});
    await vi.advanceTimersByTimeAsync(5000);
    // Nothing reaches either synthesis call, not even an empty or open line.
    expect(part).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    emit("message.delta", { messageId: "a", text: rest });
    if (edge !== "turn") emit("message.assistant", { messageId: "a", text: "Done." });
    expect(words()).toBe(edge === "turn" ? "" : "Done.");
    await sessions.stopAll();
  }
});

it("stays silent when a reply stops inside its reasoning or a stray close has no opener", async () => {
  const { emit, words } = await directorStream();
  emit("message.delta", { messageId: "a", text: "Private plan, cut" });
  emit("turn.ended", {});
  emit("system.note", { kind: "voice.spoken", messageId: "person2" });
  emit("message.assistant", { messageId: "b", text: "Private plan.</thi" });
  emit("message.assistant", { messageId: "c", text: "<think>One.</think>Private two.</think>Answer." });
  expect(words()).toBe("Answer.");
});

it.each(["tool.started", "turn.ended"])("withholds a quiet marker split by %s", async (edge) => {
  const { emit, words } = await directorStream();
  emit("message.delta", { messageId: "a", text: "<think>Private.</think>Two beds are ready. [qu" });
  emit(edge, { category: "read" });
  await vi.advanceTimersByTimeAsync(5000);
  expect(words()).toBe("Two beds are ready.");
  if (edge === "turn.ended") return;
  emit("message.delta", { messageId: "a", text: "iet]" });
  emit("message.assistant", { messageId: "a", text: "Two beds are ready. [quiet]" });
  emit("message.assistant", { messageId: "b", text: "[qui" });
  emit("message.assistant", { messageId: "c", text: "[quiet]" });
  expect(words()).toBe("Two beds are ready.");
});

it("holds a prompt-opened prefix when its closing tag is split across a flush", async () => {
  const { emit, words } = await directorStream();
  emit("message.delta", { messageId: "a", text: "Private words.</thi" });
  emit("tool.started", { category: "read" });
  expect(words()).toBe("");
  emit("message.delta", { messageId: "a", text: "nk>Use 2 < 3." });
  emit("message.assistant", { messageId: "a", text: "Use 2 < 3." });
  expect(words()).toBe("Use 2 < 3.");
});

it("filters split reasoning before streaming and comparing repeated openings", async () => {
  const { emit, words } = await directorStream();
  const delta = (messageId: string, text: string) => emit("message.delta", { messageId, text });
  emit("message.assistant", { messageId: "a", text: "Checking now." });
  emit("tool.started", { category: "read" });
  expect(words()).toBe("Checking now.");
  delta("b", "<thi");
  delta("b", "nk:opensource>Private sentence.");
  delta("b", "</think:open");
  delta("b", "source>Checking now. All ");
  expect(words()).toBe("Checking now. All");
  delta("b", "done.<think>Secret.");
  emit("message.assistant", { messageId: "b", text: "Checking now. All done." });
  emit("turn.ended", {});
  expect(words()).toBe("Checking now. All done.");
});

it("keeps reasoning out of speak across sentence boundaries and a cleaned final", async () => {
  const t = build({ streaming: true });
  await t.sessions.start(sam, "spc_alpha", { mode: "agent", engine: "local", jobId: "job_1" });
  for (const text of [
    "<thi",
    "nk>Private. More ",
    "thoughts.</th",
    "ink>Start. <think>Again.</think>End. ",
  ]) {
    t.jobs.emit("job_1", "message.delta", { messageId: "a", text });
  }
  const words = () => t.say.mock.calls.map(([text]) => text).join(" ");
  expect(words()).toBe("Start. End.");
  t.jobs.emit("job_1", "message.assistant", { messageId: "a", text: "Start. End. Tail." });
  t.jobs.emit("job_1", "message.assistant", { messageId: "b", text: "Visible <hidden>secret" });
  expect(words()).toBe("Start. End. Tail. Visible");
});

it("speaks an acknowledgement once it is final, even when its tool starts first", async () => {
  const { emit, words } = await directorStream();
  const ack = { messageId: "a", text: "I will check the build" };
  emit("message.delta", ack);
  emit("tool.started", { callId: "c" });
  expect(words()).toBe("");
  emit("message.assistant", ack);
  emit("tool.started", { callId: "d" });
  emit("message.assistant", ack);
  expect(words()).toBe(ack.text);
});
it("stays silent through thinking, repeated tools and a turn with no model text", async () => {
  const { emit, words } = await directorStream();
  emit("tool.started", { category: "think" });
  expect(words()).toBe("");
  emit("tool.started", { category: "read" });
  emit("tool.started", { category: "read" });
  await vi.advanceTimersByTimeAsync(5000);
  emit("turn.ended", {});
  expect(words()).toBe("");
});
it("speaks formatted and plain replies in the order they are finished", async () => {
  const { emit, words } = await directorStream();
  for (const [messageId, text] of [
    ["a", "The **build** passed."],
    ["b", "Two jobs remain"],
  ]) {
    emit("message.delta", { messageId, text });
    emit("message.assistant", { messageId, text });
  }
  emit("turn.ended", {});
  expect(words()).toBe("The build passed. Two jobs remain");
});
it("drops a superseded message after a steer and skips earlier queued messages", async () => {
  const { emit, words, part } = await directorStream();
  emit("message.delta", { messageId: "a", text: "Checking the " });
  part.mockClear();
  emit("steer.user", { messageId: "p2" });
  emit("system.note", { kind: "voice.spoken", messageId: "p2" });
  emit("message.assistant", { messageId: "a", text: "Checking the wrong report." });
  emit("notice", { code: "message_queued", queued: { messageId: "p3" } });
  emit("notice", { code: "message_queued", queued: { messageId: "p4" } });
  emit("message.assistant", { messageId: "b", text: "An intermediate answer." });
  emit("turn.ended", {});
  emit("system.note", { kind: "voice.spoken", messageId: "p3" });
  emit("message.assistant", { messageId: "c", text: "An older answer." });
  emit("turn.ended", {});
  emit("system.note", { kind: "voice.spoken", messageId: "p4" });
  emit("message.assistant", { messageId: "d", text: "The combined answer." });
  expect(words()).toBe("The combined answer.");
});

it("consumes a spoken goodbye locally, leaves chat alone, and stays silent", async () => {
  const t = await directorStream();
  t.listen(t.session.topic);
  const host = t.gemini.host;
  await host?.heard("Check the build.");
  await host?.heard("Thanks, Director. Let's end the voice chat.");
  await vi.advanceTimersByTimeAsync(1500);
  expect(t.sessions.activeCount()).toBe(0);
  expect(t.jobs.sent.map((x) => x.text)).toEqual(["Check the build."]);
  expect(t.jobs.stopped).toEqual([]);
  expect(t.words()).toBe("");
  expect(t.events[t.session.topic]).toContainEqual({ type: "ended", reason: "stopped" });
});
it("binds only locally submitted spoken notes, revoking them on steer, end and replacement", async () => {
  const t = await directorStream();
  const s = t.gemini.host;
  const sessionSpy = vi.spyOn(t.gemini, "open");
  const send = vi.spyOn(t.jobs, "send");
  let n = 0;
  send.mockImplementation(async (_p, _sp, _j, text) => {
    const messageId = `msg_p${++n}`;
    t.emit("steer.user", { messageId, text });
    t.emit("system.note", { kind: "voice.spoken", messageId, noteId: `msg_n${n}` });
    return "steer";
  });
  await s?.heard("First");
  const owns = (id: string) => t.sessions.stopSpoken(directorOf("usr_sam", "spc_alpha", "job_1"), id);
  await s?.heard("Second");
  await expect(owns("msg_n1")).rejects.toThrow();
  t.emit("turn.ended", {});
  await expect(owns("msg_n2")).rejects.toThrow();
  await s?.heard("Third");
  await t.sessions.start(sam, "spc_alpha", {
    mode: "agent",
    engine: "local",
    jobId: "job_1",
    director: true,
  });
  await expect(owns("msg_n3")).rejects.toThrow();
  t.emit("system.note", { kind: "voice.spoken", messageId: "msg_p3", noteId: "msg_n3" });
  await expect(owns("msg_n3")).rejects.toThrow();
  await t.gemini.host?.heard("Fourth");
  expect(sessionSpy).toHaveBeenCalledTimes(1);
  await owns("msg_n4");
  expect(t.sessions.activeCount()).toBe(0);
});
it("speaks only the latest steer's delayed stream and removes its repeated opening", async () => {
  const t = await directorStream();
  await t.gemini.host?.heard("Check the report.");
  t.emit("system.note", { kind: "voice.spoken" });
  t.emit("message.delta", { messageId: "old", text: "Checking" });
  await vi.advanceTimersByTimeAsync(100);
  await t.gemini.host?.heard("Check the build instead.");
  t.emit("system.note", { kind: "voice.spoken" });
  t.emit("tool.started", { name: "lookup" });
  await vi.advanceTimersByTimeAsync(2500);
  t.emit("message.assistant", { messageId: "old", text: "Checking the report." });
  expect(t.words()).toBe("");
  expect(t.jobs.sent).toHaveLength(2);
  t.emit("message.delta", { messageId: "late", text: "<think>Private.</think>I'll check " });
  expect(t.words()).toBe("I'll check");
  t.emit("message.delta", { messageId: "late", text: "the build." });
  expect(t.words()).toBe("I'll check the build.");
  t.emit("message.delta", { messageId: "answer", text: "I'll check the " });
  t.emit("message.assistant", { messageId: "answer", text: "I'll check the build. The build passed." });
  expect(t.words()).toBe("I'll check the build. The build passed.");
});

it.each(["Hello!", "Four."])("speaks a direct response once, as soon as it is final: %s", async (text) => {
  const t = await directorStream();
  const reply = { messageId: "quick", text };
  t.emit("message.delta", reply);
  expect(t.words()).toBe("");
  t.emit("message.assistant", reply);
  expect(t.words()).toBe(text);
  await vi.advanceTimersByTimeAsync(1500);
  t.emit("turn.ended", {});
  expect(t.words()).toBe(text);
});

it("waits silently for a queued request and preserves a delayed direct answer", async () => {
  const t = await directorStream();
  vi.spyOn(t.jobs, "send").mockImplementation(async (_p, _s, _j, text) => {
    t.emit("notice", { code: "message_queued", queued: { messageId: "msg_wait", text } });
    return "queued";
  });
  await t.gemini.host?.heard("When will you be ready?");
  await vi.advanceTimersByTimeAsync(700);
  t.emit("turn.ended", {});
  t.emit("message.user", { messageId: "msg_wait", text: "When will you be ready?" });
  t.emit("system.note", { kind: "voice.spoken", messageId: "msg_wait" });
  t.emit("message.assistant", { messageId: "answer", text: "I will be ready in ten minutes." });
  expect(t.words()).toBe("I will be ready in ten minutes.");
});

it("reads only this session's Director replies independently of speech and interruption", async () => {
  const t = await directorStream();
  const { sessionId, topic } = t.session;
  const off = t.listen(topic);
  const mute = (muted: boolean) => t.sessions.control(sessionId, "usr_sam", { type: "speaker", muted });
  t.emit("message.assistant", { messageId: "other", text: "Other session" });
  expect(t.events[topic]).toEqual([]);
  t.part.mockClear();
  vi.spyOn(t.jobs, "send").mockImplementation(async (_p, _s, _j, text) => {
    t.emit("message.user", { messageId: "mine", text });
    t.emit("system.note", { kind: "voice.spoken", messageId: "mine", noteId: "note1" });
    return "turn";
  });
  await t.gemini.host?.heard("Check the garden");
  mute(true);
  expect(t.interrupt).toHaveBeenCalledOnce();
  t.emit("tool.started", { callId: "tool", name: "private" });
  t.emit("message.delta", { messageId: "a", text: "<think>private</think>Two beds [qu" });
  mute(false);
  t.emit("message.assistant", { messageId: "a", text: "Two beds are ready. [quiet]" });
  expect(t.words()).toBe("");
  t.sessions.control(sessionId, "usr_sam", { type: "barge_in" });
  t.emit("message.assistant", { messageId: "b", text: "<hidden>private</hidden>Plant tomorrow." });
  t.emit("message.assistant", { messageId: "c", text: "[quiet]" });
  t.emit("turn.ended", {});
  t.emit("message.assistant", { messageId: "d", text: "Unrelated" });
  expect(t.events[topic]?.filter((e) => "type" in e && e.type === "director.reply" && e.text)).toEqual([
    { type: "director.reply", messageId: "a", text: "Two beds" },
    { type: "director.reply", messageId: "a", text: "Two beds are ready." },
    { type: "director.reply", messageId: "b", text: "Plant tomorrow." },
  ]);
  off();
  await t.sessions.stopAll();
});

it("cuts audio on provisional detection but retains the pending reply and its word cursor", async () => {
  const t = await directorStream();
  const host = t.gemini.host;
  if (!host) throw new Error("Missing voice host");
  host.speechStarted?.();
  expect(t.supersede).toHaveBeenCalledOnce();
  t.emit("message.delta", { messageId: "a", text: "<think>Private.</think>The garden " });
  expect(t.words()).toBe("The garden");
  t.sessions.control(t.session.sessionId, "usr_sam", { type: "barge_in", provisional: true });
  expect(t.supersede).toHaveBeenCalledTimes(2);
  t.emit("message.assistant", { messageId: "a", text: "The garden is ready." });
  expect(t.words()).toBe("The garden is ready.");
  expect(t.jobs.sent).toEqual([]);
  await t.sessions.stopAll();
});

it("supersedes on confirmed speech before validation and never replays an interrupted answer", async () => {
  const t = await directorStream();
  const host = t.gemini.host;
  if (!host) throw new Error("Missing voice host");
  t.emit("message.delta", { messageId: "old", text: "Checking " });
  t.part.mockClear();
  host.speechStarted?.();
  const sent = host.heard("Check the new list");
  t.emit("message.assistant", { messageId: "old", text: "Checking the old list." });
  await sent;
  t.emit("steer.user", { messageId: "new" });
  t.emit("system.note", { kind: "voice.spoken", messageId: "new" });
  t.emit("message.assistant", { messageId: "old", text: "Checking the old list." });
  t.emit("message.assistant", { messageId: "fresh", text: "New list ready." });
  expect(t.words()).toBe("New list ready.");
  t.sessions.control(t.session.sessionId, "usr_sam", { type: "barge_in" });
  host.speechStarted?.();
  t.emit("message.assistant", { messageId: "late", text: "Stale." });
  expect(t.words()).toBe("New list ready.");
  await t.sessions.stopAll();
});
