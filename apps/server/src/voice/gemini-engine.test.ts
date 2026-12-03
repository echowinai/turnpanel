import { EventEmitter } from "node:events";
import { loadServerConfig } from "@turnpanel/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordingSink } from "./fakes.js";
import { type GeminiSocket, GeminiVoiceEngine } from "./gemini-engine.js";
import type { EngineHost, EngineInit } from "./types.js";

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  closed = false;
  constructor(readonly url: string) {
    super();
  }
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close() {
    this.closed = true;
    this.emit("close");
  }
  /** What Google would send. */
  serve(msg: object) {
    this.emit("message", Buffer.from(JSON.stringify(msg)));
  }
}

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
  it("connects with the key, sends the setup first, and is ready on setupComplete", async () => {
    const { open, sockets, sink } = setup();
    await open();
    expect(sockets[0]?.url).toContain("generativelanguage.googleapis.com");
    expect(sockets[0]?.url).toContain("key=key-for-tests");
    const setup1 = setupOf(sockets[0]);
    expect(setup1.model).toBe("models/gemini-3.8-live");
    expect(setup1.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
    const names = setup1.tools[0]?.functionDeclarations.map((t) => t.name);
    expect(names).toEqual(["ask_agent", "note_aside"]);
    expect(setup1.tools[0]?.functionDeclarations[0]?.behavior).toBe("NON_BLOCKING");
    expect(JSON.stringify(setup1)).not.toContain(String.fromCharCode(0x2014));
    expect(sink.rec.states).toContain("listening");
  });

  it("treats a close before setup as a refusal, naming the key", async () => {
    const { engine, sockets } = setup();
    const pending = engine.open(init, {
      sink: recordingSink(),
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

  it("plays Gemini's speech at 24 kHz, converts other rates, and flushes when it is interrupted", async () => {
    const { open, sockets, sink } = setup();
    await open();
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
    expect(sink.rec.flushes).toBe(1);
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

  it("hands ask_agent to the job and returns progress and the answer as results of that call", async () => {
    const { open, sockets, delegated } = setup();
    await open();
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Summarise the report" } }] },
    });
    expect(delegated[0]?.text).toBe("Summarise the report");
    delegated[0]?.progress("Reading report.md");
    const interim = responses(sockets[0] as FakeSocket)[0];
    expect(interim).toMatchObject({
      id: "c1",
      name: "ask_agent",
      scheduling: "WHEN_IDLE",
      willContinue: true,
      response: { note: "Reading report.md" },
    });
    // The instructions to the server sit beside the response, never inside it.
    expect(JSON.stringify(interim?.response)).not.toContain("WHEN_IDLE");
  });

  it("closes the call with the answer when the job finishes", async () => {
    const { open, sockets } = setup(async () => "The report says sales rose.");
    await open();
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Summarise" } }] },
    });
    await vi.waitFor(() => expect(responses(sockets[0] as FakeSocket).length).toBe(1));
    expect(responses(sockets[0] as FakeSocket)[0]).toMatchObject({
      response: { result: "The report says sales rose." },
      willContinue: false,
      scheduling: "WHEN_IDLE",
    });
  });

  it("says a failure in words instead of hanging", async () => {
    const { open, sockets } = setup(async () => {
      throw new Error("The job couldn't start.");
    });
    await open();
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Do it" } }] },
    });
    await vi.waitFor(() => expect(responses(sockets[0] as FakeSocket).length).toBe(1));
    expect(responses(sockets[0] as FakeSocket)[0]).toMatchObject({
      response: { error: "The job couldn't start." },
      willContinue: false,
    });
  });

  it("answers asides at once without reaching the job, silently for noise and stops", async () => {
    const { open, sockets, delegated, sink } = setup();
    await open();
    sockets[0]?.serve({
      toolCall: {
        functionCalls: [{ id: "a1", name: "note_aside", args: { text: "hi there", kind: "social" } }],
      },
    });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "a2", name: "note_aside", args: { text: "mm", kind: "noise" } }] },
    });
    const [social, noise] = responses(sockets[0] as FakeSocket);
    expect(social).toMatchObject({ id: "a1", scheduling: "WHEN_IDLE", willContinue: false });
    expect(noise).toMatchObject({ id: "a2", scheduling: "SILENT" });
    expect(delegated).toHaveLength(0);
    expect(sink.rec.flushes).toBe(0);
  });

  it("a stop aside cancels the running request and silences the speaker", async () => {
    const { open, sockets, delegated, sink } = setup();
    await open();
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Long job" } }] },
    });
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "a1", name: "note_aside", args: { text: "stop", kind: "stop" } }] },
    });
    expect(delegated[0]?.signal.aborted).toBe(true);
    expect(sink.rec.flushes).toBe(1);
    expect(responses(sockets[0] as FakeSocket).at(-1)).toMatchObject({ id: "a1", scheduling: "SILENT" });
  });

  it("a new request replaces the one running, and a cancellation from Gemini aborts it", async () => {
    const { open, sockets, delegated } = setup();
    await open();
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "First" } }] },
    });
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
    sockets[0]?.serve({
      toolCall: { functionCalls: [{ id: "c1", name: "ask_agent", args: { text: "Work" } }] },
    });
    await session.close();
    expect(sockets[0]?.closed).toBe(true);
    expect(delegated[0]?.signal.aborted).toBe(true);
  });
});
