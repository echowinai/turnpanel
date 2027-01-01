import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSocket, recordingSink } from "./fakes.js";
import { type GeminiSocket, GeminiVoiceEngine } from "./gemini-engine.js";
import type { EngineHost, EngineInit } from "./types.js";

const config = (env: Record<string, string> = {}) =>
  loadServerConfig({ platform: "linux", home: "/home/sam", env });

const init: EngineInit = {
  mode: "agent",
  language: "en",
  personId: "usr_sam",
  spaceId: "spc_alpha",
  geminiKey: "key-for-tests",
  geminiVoice: "Kore",
};

function setup(delegate?: EngineHost["delegate"]) {
  const sockets: FakeSocket[] = [];
  const sink = recordingSink();
  const delegated: { text: string; progress: (n: string) => void; signal: AbortSignal }[] = [];
  const host: EngineHost = {
    sink,
    heard: async () => "turn",

    delegate:
      delegate ??
      ((text, progress, signal) =>
        new Promise<string>(() => {
          delegated.push({ text, progress, signal });
        })),
  };
  const engine = new GeminiVoiceEngine({
    config: () => config(),
    socket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      queueMicrotask(() => s.emit("open"));
      return s as unknown as GeminiSocket;
    },
  });
  const open = async () => {
    const pending = engine.open(init, host);
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBe(1));
    sockets[0]?.serve({ setupComplete: {} });
    return pending;
  };
  return { engine, sockets, sink, host, delegated, open };
}

interface Setup {
  model: string;
  generationConfig: { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: string } } } };
  tools: { functionDeclarations: { name: string; behavior?: string }[] }[];
  sessionResumption: unknown;
}
const setupOf = (s: FakeSocket | undefined): Setup =>
  ((s?.sent[0] ?? { setup: {} }) as { setup: Setup }).setup;

const responses = (s: FakeSocket) =>
  s.sent.flatMap(
    (m) =>
      (m.toolResponse as { functionResponses: Record<string, unknown>[] } | undefined)?.functionResponses ??
      [],
  );

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => vi.useRealTimers());

describe("Gemini Live engine", () => {
  it("speaks one goodbye after 30 seconds, never delegates it, and ends after its turn", async () => {
    const { open, sockets, sink, delegated } = setup();
    await open();
    const socket = sockets[0] as FakeSocket;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(socket.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.sent[1]).toMatchObject({
      realtimeInput: { text: expect.stringContaining("Feel free to call me again") },
    });
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "x", name: "ask_agent", args: { text: "Goodbye" } }] },
    });
    expect(delegated).toHaveLength(0);
    socket.serve({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } }] },
      },
    });
    expect(sink.rec.audio).toHaveLength(1);
    expect(sink.rec.ended).toEqual([]);
    socket.serve({ serverContent: { turnComplete: true } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.rec.ended).toEqual(["idle"]);
    expect(socket.closed).toBe(true);
    expect(socket.sent).toHaveLength(2);
  });

  it("waits for speech, work and playback to finish before counting silence", async () => {
    const result = Promise.withResolvers<string>();
    const { open, sockets, sink } = setup(() => result.promise);
    await open();
    const socket = sockets[0] as FakeSocket;
    const goodbyes = () => socket.sent.filter((m) => m.realtimeInput);
    await vi.advanceTimersByTimeAsync(29_000);
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    await vi.advanceTimersByTimeAsync(35_000);
    socket.serve({ voiceActivity: { type: "ACTIVITY_END" } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "x", name: "ask_agent", args: { text: "Check my calendar" } }] },
    });
    await vi.advanceTimersByTimeAsync(35_000);
    result.resolve("Free all afternoon");
    await vi.advanceTimersByTimeAsync(0);
    socket.serve({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } }] },
      },
    });
    await vi.advanceTimersByTimeAsync(35_000);
    socket.serve({ serverContent: { turnComplete: true } });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(goodbyes()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(goodbyes()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sink.rec.ended).toEqual(["idle"]);
  });

  it("does not say goodbye after a manual stop", async () => {
    const { open, sockets } = setup();
    const session = await open();
    await session.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets[0]?.sent).toHaveLength(1);
  });

  it("connects with the key, sends the setup first, and is ready on setupComplete", async () => {
    const { open, sockets, sink } = setup();
    await open();
    expect(sockets[0]?.url).toContain("generativelanguage.googleapis.com");
    expect(sockets[0]?.url).toContain("key=key-for-tests");
    const setup1 = setupOf(sockets[0]);
    expect(setup1.model).toBe("models/gemini-3.8-live");
    expect(setup1.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
    const names = setup1.tools[0]?.functionDeclarations.map((t) => t.name);
    expect(names).toEqual(["ask_agent", "stop_request"]);
    expect(setup1.tools[0]?.functionDeclarations[0]?.behavior).toBe("NON_BLOCKING");
    expect(JSON.stringify(setup1)).not.toContain(String.fromCharCode(0x2014));
    expect(sink.rec.states).toContain("listening");
  });

  it("treats a close before setup as a refusal, naming the key", async () => {
    const { engine, sockets } = setup();
    const pending = engine.open(init, {
      sink: recordingSink(),
      heard: async () => "turn",
      delegate: async () => "",
    });
    const settled = expect(pending).rejects.toThrow(/refused the connection/);
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    sockets[0]?.emit("close");
    await settled;
  });

  it("gives up with a clear message when Gemini never answers", async () => {
    const { engine } = setup();
    const quick = new GeminiVoiceEngine({
      config: () => config(),
      socket: () => new FakeSocket("x") as unknown as GeminiSocket,
      setupTimeoutMs: 1000,
    });
    const pending = quick.open(init, {
      sink: recordingSink(),
      heard: async () => "turn",
      delegate: async () => "",
    });
    const settled = expect(pending).rejects.toThrow(/didn't answer in time/);
    await vi.advanceTimersByTimeAsync(1100);
    await settled;
    expect(engine.id).toBe("gemini");
  });

  it("is off in air-gapped mode and without a key, and says what to do", async () => {
    const off = new GeminiVoiceEngine({ config: () => config({ TURNPANEL_AIR_GAP: "on" }) });
    expect(off.availability("agent")).toEqual({
      available: false,
      reason: expect.stringContaining("air-gapped"),
    });
    await expect(off.open(init, {} as EngineHost)).rejects.toThrow("air-gapped");
    const { engine } = setup();
    await expect(engine.open({ ...init, geminiKey: undefined }, {} as EngineHost)).rejects.toThrow(
      "voice.gemini",
    );
  });

  it("sends microphone audio as 16 kHz PCM, holding what arrives before it is ready", async () => {
    const { engine, sockets } = setup();
    const pending = engine.open(init, {
      sink: recordingSink(),
      heard: async () => "turn",
      delegate: async () => "",
    });
    await vi.waitFor(() => expect(sockets[0]?.sent.length).toBe(1));
    sockets[0]?.serve({ setupComplete: {} });
    const session = await pending;
    session.pushAudio(Int16Array.from([1, -2, 3]));
    const last = sockets[0]?.sent.at(-1) as { realtimeInput: { audio: { mimeType: string; data: string } } };
    const audio = last.realtimeInput.audio;
    expect(audio.mimeType).toBe("audio/pcm;rate=16000");
    expect([...Buffer.from(audio.data, "base64")]).toEqual([1, 0, 254, 255, 3, 0]);
    session.setMuted(true);
    const count = sockets[0]?.sent.length;
    session.pushAudio(Int16Array.from([9]));
    expect(sockets[0]?.sent.length).toBe(count);
  });

  it("plays Gemini's speech at 24 kHz, converts other rates and keeps queued speech through a provider interruption", async () => {
    const { open, sockets, sink } = setup();
    await open();
    sockets[0]?.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    const bytes = Buffer.alloc(480 * 2);
    sockets[0]?.serve({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: bytes.toString("base64") } }],
        },
      },
    });
    sockets[0]?.serve({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=16000", data: bytes.toString("base64") } }],
        },
      },
    });
    expect(sink.rec.audio).toEqual([
      { samples: 480, rate: 24_000 },
      { samples: 720, rate: 24_000 },
    ]);
    expect(sink.rec.states).toContain("speaking");
    sockets[0]?.serve({ serverContent: { interrupted: true } });
    expect(sink.rec.flushes).toBe(0);
    expect(sink.rec.states.at(-1)).toBe("listening");
  });

  it("builds transcripts from the pieces and finalises them at the end of the turn", async () => {
    const { open, sockets, sink } = setup();
    await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "open the " } } });
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "report" } } });
    sockets[0]?.serve({ serverContent: { outputTranscription: { text: "Opening it." } } });
    sockets[0]?.serve({ serverContent: { turnComplete: true } });
    expect(sink.rec.transcripts).toContainEqual({ role: "user", text: "open the report", final: false });
    expect(sink.rec.transcripts).toContainEqual({ role: "user", text: "open the report", final: true });
    expect(sink.rec.transcripts).toContainEqual({ role: "assistant", text: "Opening it.", final: true });
  });

  it("ignores self-triggered requests and stops without interrupting the original job", async () => {
    const { open, sockets, delegated, sink } = setup();
    await open();
    const socket = sockets[0] as FakeSocket;
    const ask = (id: string) =>
      socket.serve({
        toolCall: { functionCalls: [{ id, name: "ask_agent", args: { text: "Review the plan" } }] },
      });
    socket.serve({ serverContent: { inputTranscription: { text: "Review the plan" } } });
    ask("one");
    delegated[0]?.progress("Reviewing");
    socket.serve({ serverContent: { outputTranscription: { text: "Reviewing" }, turnComplete: true } });
    ask("two");
    socket.serve({
      toolCall: { functionCalls: [{ id: "stop", name: "stop_request", args: {} }] },
    });
    expect(delegated).toHaveLength(1);
    expect(delegated[0]?.signal.aborted).toBe(false);
    expect(sink.rec.flushes).toBe(0);
    expect(responses(socket).slice(-2)).toMatchObject([{ scheduling: "SILENT" }, { scheduling: "SILENT" }]);
    socket.serve({ serverContent: { inputTranscription: { text: "Review the plan again" } } });
    ask("three");
    expect(delegated).toHaveLength(2);
  });

  it("accepts an interruption before the transcript and ignores a second call after late captions", async () => {
    const { open, sockets, delegated } = setup();
    await open();
    const socket = sockets[0] as FakeSocket;
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({ serverContent: { interrupted: true } });
    socket.serve({ serverContent: { turnComplete: true } });
    socket.serve({
      toolCall: {
        functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Show the schedule" } }],
      },
    });
    socket.serve({ serverContent: { inputTranscription: { text: "Stop and show the schedule" } } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "c2", name: "ask_agent", args: { text: "Show the schedule" } }] },
    });
    expect(delegated).toHaveLength(1);
    expect(delegated[0]?.signal.aborted).toBe(false);
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "c3", name: "ask_agent", args: { text: "Show tomorrow" } }] },
    });
    expect(delegated).toHaveLength(2);
  });

  it("keeps progress in the chat without scheduling intermediate speech", async () => {
    const { open, sockets, delegated } = setup();
    await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "Summarise the report" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Summarise the report" } }] },
    });
    expect(delegated[0]?.text).toBe("Summarise the report");
    delegated[0]?.progress("Reading report.md");
    expect(responses(sockets[0] as FakeSocket)).toHaveLength(0);
  });

  it("acknowledges a slow request once and preserves the answer even if both arrive before playback", async () => {
    const result = Promise.withResolvers<string>();
    const { open, sockets, sink } = setup(() => result.promise);
    await open();
    const socket = sockets[0] as FakeSocket;
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Check my calendar" } }] },
    });
    await vi.advanceTimersByTimeAsync(1199);
    expect(responses(socket)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(responses(socket)).toEqual([
      expect.objectContaining({
        id: "c1",
        response: { pending: true },
        scheduling: "WHEN_IDLE",
        willContinue: true,
      }),
    ]);
    await vi.advanceTimersByTimeAsync(15000);
    expect(responses(socket)).toHaveLength(1);
    result.resolve("Your afternoon is free.");
    await vi.advanceTimersByTimeAsync(0);
    expect(responses(socket)[1]).toMatchObject({
      id: "c1",
      response: { result: "Your afternoon is free." },
      willContinue: false,
    });
    for (const text of ["Let me check that for you.", "Your afternoon is free.", "Again."]) {
      socket.serve({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } }] },
          outputTranscription: { text },
          turnComplete: true,
        },
      });
    }
    expect(sink.rec.audio).toHaveLength(2);
    expect(sink.rec.transcripts.filter((t) => t.final).map((t) => t.text)).toEqual([
      "Let me check that for you.",
      "Your afternoon is free.",
    ]);
  });

  it("interrupts the acknowledgement without losing a queued final answer", async () => {
    const result = Promise.withResolvers<string>();
    const { open, sockets, sink } = setup(() => result.promise);
    const session = await open();
    const socket = sockets[0] as FakeSocket;
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Check my calendar" } }] },
    });
    await vi.advanceTimersByTimeAsync(1200);
    const audio = {
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } }] },
      },
    };
    socket.serve(audio);
    result.resolve("Your afternoon is free.");
    await vi.advanceTimersByTimeAsync(0);
    session.interrupt();
    socket.serve(audio);
    expect(sink.rec.audio).toHaveLength(1);
    socket.serve({ serverContent: { turnComplete: true } });
    socket.serve(audio);
    expect(sink.rec.audio).toHaveLength(2);
  });

  it("cancels the acknowledgement when the request is cancelled", async () => {
    const { open, sockets } = setup();
    await open();
    const socket = sockets[0] as FakeSocket;
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Look it up" } }] },
    });
    socket.serve({ toolCallCancellation: { ids: ["c1"] } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(responses(socket)).toEqual([]);
  });

  it("closes the call with the answer when the job finishes", async () => {
    const { open, sockets, sink } = setup(async () => "The report says sales rose.");
    await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "Summarise" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Summarise" } }] },
    });
    await vi.waitFor(() => expect(responses(sockets[0] as FakeSocket).length).toBe(1));
    await vi.advanceTimersByTimeAsync(5000);
    expect(responses(sockets[0] as FakeSocket)).toHaveLength(1);
    expect(responses(sockets[0] as FakeSocket)[0]).toMatchObject({
      response: { result: "The report says sales rose." },
      willContinue: false,
      scheduling: "WHEN_IDLE",
    });
    sockets[0]?.serve({
      serverContent: { outputTranscription: { text: "Sales rose." }, turnComplete: true },
    });
    expect(sink.rec.transcripts.at(-1)).toMatchObject({ role: "assistant", text: "Sales rose." });
  });

  it("says a failure in words instead of hanging", async () => {
    const { open, sockets } = setup(async () => {
      throw new Error("The job couldn't start.");
    });
    await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "Do it" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Do it" } }] },
    });
    await vi.waitFor(() => expect(responses(sockets[0] as FakeSocket).length).toBe(1));
    expect(responses(sockets[0] as FakeSocket)[0]).toMatchObject({
      response: { error: "The job couldn't start." },
      willContinue: false,
    });
  });

  it("plays a single greeting and never starts another spoken turn on output alone", async () => {
    const { open, sockets, sink } = setup();
    const session = await open();
    const socket = sockets[0] as FakeSocket;
    const audio = {
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" } }] },
      },
    };
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve({ serverContent: { inputTranscription: { text: "Hello" } } });
    socket.serve(audio);
    socket.serve(audio);
    socket.serve({ serverContent: { turnComplete: true } });
    socket.serve(audio);
    expect(sink.rec.audio).toHaveLength(2);
    expect(responses(socket)).toEqual([]);
    socket.serve({ voiceActivity: { type: "ACTIVITY_START" } });
    socket.serve(audio);
    session.interrupt();
    socket.serve(audio);
    expect(sink.rec.audio).toHaveLength(3);
    expect(sink.rec.flushes).toBe(1);
  });

  it("an explicit stop cancels the running request and silences the speaker", async () => {
    const { open, sockets, delegated, sink } = setup();
    await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "Long job" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Long job" } }] },
    });
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "stop" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "a1", name: "stop_request", args: {} }] },
    });
    expect(delegated[0]?.signal.aborted).toBe(true);
    expect(sink.rec.flushes).toBe(1);
    expect(responses(sockets[0] as FakeSocket).at(-1)).toMatchObject({ id: "a1", scheduling: "SILENT" });
  });

  it("a new request replaces the one running, and a cancellation from Gemini aborts it", async () => {
    const { open, sockets, delegated } = setup();
    await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "First" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "First" } }] },
    });
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "Second" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c2", name: "ask_agent", args: { text: "Second" } }] },
    });
    expect(delegated[0]?.signal.aborted).toBe(true);
    expect(delegated[1]?.signal.aborted).toBe(false);
    sockets[0]?.serve({ toolCallCancellation: { ids: ["c2"] } });
    expect(delegated[1]?.signal.aborted).toBe(true);
  });

  it("reconnects with the resumption handle when Gemini says goAway, and ends after repeated failures", async () => {
    const { open, sockets, sink } = setup();
    await open();
    sockets[0]?.serve({ sessionResumptionUpdate: { resumable: true, newHandle: "handle-1" } });
    sockets[0]?.serve({ goAway: { timeLeft: "5s" } });
    await vi.waitFor(() => expect(sockets.length).toBe(2));
    await vi.waitFor(() => expect(sockets[1]?.sent.length).toBe(1));
    expect(setupOf(sockets[1]).sessionResumption).toEqual({ handle: "handle-1" });
    sockets[1]?.serve({ setupComplete: {} });
    for (let i = 2; i <= 4; i++) {
      sockets[i - 1]?.emit("close");
      await vi.waitFor(() => expect(sockets.length).toBe(i + 1));
    }
    sockets[4]?.emit("close");
    expect(sink.rec.ended).toEqual(["disconnected"]);
    expect(sink.rec.errors[0]?.code).toBe("disconnected");
  });

  it("closes its socket and stops what is running when the session ends", async () => {
    const { open, sockets, delegated } = setup();
    const session = await open();
    sockets[0]?.serve({ serverContent: { inputTranscription: { text: "Work" } } });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Work" } }] },
    });
    await session.close();
    expect(sockets[0]?.closed).toBe(true);
    expect(delegated[0]?.signal.aborted).toBe(true);
  });
});
