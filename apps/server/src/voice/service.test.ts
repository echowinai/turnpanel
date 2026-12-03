import type { JobEvent } from "@turnpanel/api";
import { VOICE_UP_SAMPLE_RATE, type VoiceEvent } from "@turnpanel/api/voice-live";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Database } from "../storage/database.js";
import { Hub } from "../stream/hub.js";
import { MemoryAudit, session as principalOf } from "../testing/fakes.js";
import type { JobPort } from "./job-port.js";
import { VoiceServiceImpl } from "./service.js";
import { IDLE_END_MS, RECONNECT_GRACE_MS, VoiceSessions } from "./sessions.js";
import { type VoiceCredentials, VoiceSettingsStore } from "./settings.js";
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
  async send(_p: unknown, _s: string, jobId: string, text: string) {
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

function build(opts: { gemini?: StubGemini } = {}) {
  const hub = new Hub();
  const cluster = Database.openMemory("cluster");
  cluster.run(
    "insert into workspace (id, name, created_at) values ('wsp_1', 'Example', '2026-10-25T00:00:00Z')",
  );
  const settings = new VoiceSettingsStore(cluster);
  const gemini = opts.gemini ?? new StubGemini();
  const jobs = new FakeJobs(hub);
  const credentials: VoiceCredentials = { gemini: () => ({ key: "key-for-tests", source: "space" }) };
  const service = new VoiceServiceImpl({ gemini, settings, credentials, jobs });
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
    settings,
    jobs,
    gemini,
    sessions,
    audit,
    events,
    listen,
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
    const started = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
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
    await t.sessions.start(sam, "spc_alpha", { mode: "agent", jobId: "job_1" });
    const abort = new AbortController();
    const answer = gemini.host?.delegate("Then deploy", () => undefined, abort.signal) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    expect(t.jobs.sent).toEqual([{ jobId: "job_1", text: "Then deploy" }]);
    // The turn that was already running ends first: that is not the answer.
    t.jobs.emit("job_1", "message.assistant", { messageId: "msg_0", text: "Earlier reply." });
    t.jobs.emit("job_1", "turn.ended", { outcome: "done" });
    t.jobs.emit("job_1", "message.assistant", { messageId: "msg_1", text: "Deployed." });
    t.jobs.emit("job_1", "turn.ended", { outcome: "done" });
    await expect(answer).resolves.toBe("Earlier reply. Deployed.");

    const second = gemini.host?.delegate("Something else", () => undefined, abort.signal) as Promise<string>;
    await vi.advanceTimersByTimeAsync(1);
    abort.abort();
    await second;
    expect(t.jobs.stopped).toEqual(["job_1"]);
  });

  it("reports a failed turn and an approval that needs the screen", async () => {
    const gemini = new StubGemini();
    const t = build({ gemini });
    await t.sessions.start(sam, "spc_alpha", { mode: "agent", jobId: "job_1" });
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
    await expect(build({ gemini: air }).sessions.start(sam, "spc_alpha", { mode: "agent" })).rejects.toThrow(
      "Use local voice",
    );
  });
});

describe("organization voice policy", () => {
  it("honours the admin switch", async () => {
    const t = build();
    t.settings.setModes({ agent: false });
    await expect(t.sessions.start(sam, "spc_alpha", { mode: "agent" })).rejects.toThrow("turned off");
  });
});

describe("sessions", () => {
  it("records the start and the end in the audit log, with the length of the session", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", { mode: "agent", jobId: "job_1" });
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
    const first = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    t.listen(first.topic);
    const second = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    expect(t.sessions.owns(first.sessionId, "usr_sam")).toBe(false);
    expect(t.sessions.owns(second.sessionId, "usr_sam")).toBe(true);
    expect(t.events[first.topic]).toContainEqual({ type: "ended", reason: "replaced" });
    expect(t.sessions.activeCount()).toBe(1);
  });

  it("lets only the owner use a session", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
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
    const started = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    t.listen(started.topic);
    t.sessions.pushAudio(started.sessionId, "usr_sam", { pcm: new Int16Array(1600), sampleRate: 48_000 });
    expect(t.events[started.topic]?.[0]).toMatchObject({ type: "error", code: "bad_audio" });
  });

  it("tells a client that just subscribed where the session is", async () => {
    const t = build();
    const started = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    t.listen(started.topic);
    t.sessions.subscribed(started.sessionId);
    expect(t.events[started.topic]).toEqual([{ type: "state", state: "listening" }]);
  });

  it("ends a session nobody is listening to after the reconnect grace, and one that went quiet", async () => {
    const t = build();
    const gone = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    t.sessions.sweep();
    t.advance(RECONNECT_GRACE_MS - 1);
    t.sessions.sweep();
    expect(t.sessions.owns(gone.sessionId, "usr_sam")).toBe(true);
    t.advance(2);
    t.sessions.sweep();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sessions.owns(gone.sessionId, "usr_sam")).toBe(false);
    expect(t.audit.events.at(-1)?.details).toMatchObject({ reason: "disconnected" });

    const quiet = await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    t.listen(quiet.topic);
    t.advance(IDLE_END_MS + 1);
    t.sessions.sweep();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.audit.events.at(-1)?.details).toMatchObject({ reason: "idle" });
  });

  it("stops everything on shutdown", async () => {
    const t = build();
    await t.sessions.start(sam, "spc_alpha", { mode: "agent" });
    await t.sessions.stopAll();
    expect(t.sessions.activeCount()).toBe(0);
  });
});

describe("settings", () => {
  it("keeps Gemini choices separate and ignores obsolete local preferences", () => {
    const t = build();
    expect(t.settings.person("usr_sam")).toEqual({ geminiVoice: "Puck", language: "en" });
    t.settings.setPerson("usr_sam", { geminiVoice: "Kore" });
    expect(t.settings.person("usr_sam").geminiVoice).toBe("Kore");
    expect(t.settings.person("usr_priya").geminiVoice).toBe("Puck");
    expect(t.settings.modes()).toEqual({ agent: true });
  });
});
