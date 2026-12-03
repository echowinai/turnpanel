import { EventEmitter } from "node:events";
import { ApiError } from "@turnpanel/api";
import { VOICE_DOWN_SAMPLE_RATE, VOICE_UP_SAMPLE_RATE, type VoiceMode } from "@turnpanel/api/voice-live";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import { WebSocket } from "ws";
import {
  ASIDE_KINDS,
  ASIDE_TOOL,
  ASK_TOOL,
  type AsideKind,
  buildInstruction,
  buildTools,
} from "./gemini-persona.js";
import { floatToInt16, int16ToFloat, resampleLinear } from "./pcm.js";
import type { EngineHost, EngineInit, EngineSession, VoiceEngine } from "./types.js";

/**
 * Gemini Live as the talker (voice.md section 4), reached over a WebSocket from the server, so the key never
 * reaches the browser. Gemini hears, handles turn-taking and barge-in itself, and speaks. Whatever is work
 * goes to the job through `host.delegate`; what the job answers is handed back as the result of the call.
 *
 * The model id is the one v1 shipped with. Unverified on a live run: whether the id is the GA one the socket accepts.
 */
export const GEMINI_LIVE_MODEL = "gemini-3.8-live";
const MIC_MIME = `audio/pcm;rate=${VOICE_UP_SAMPLE_RATE}`;
/** Gemini ends a connection after about ten minutes and says so; we come back with the handle it gave us. */
const MAX_RECONNECTS = 3;
const SETUP_TIMEOUT_MS = 15_000;
/** Speaking state lingers this long after the last audio, so it doesn't flicker between sentences. */
const SPEAKING_TAIL_MS = 500;
/** Microphone audio held while the socket is (re)connecting: about two seconds. */
const MAX_HELD_BYTES = VOICE_UP_SAMPLE_RATE * 2 * 2;
/** The one line a result-only request gets, said by the talker in its own words. */
export const QUIET_ACK = "On it. I'll let you know when it's done.";

/** The part of a WebSocket the engine uses; the `ws` package satisfies it and tests fake it. */
export interface GeminiSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  on(event: "open", fn: () => void): unknown;
  on(event: "message", fn: (data: Buffer | string) => void): unknown;
  on(event: "close", fn: () => void): unknown;
  on(event: "error", fn: (err: Error) => void): unknown;
}
export type SocketFactory = (url: string) => GeminiSocket;

export interface GeminiEngineOptions {
  config: () => ServerConfig;
  socket?: SocketFactory;
  setupTimeoutMs?: number;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => (typeof v === "object" && v !== null ? (v as Json) : undefined);

export class GeminiVoiceEngine implements VoiceEngine {
  readonly id = "gemini" as const;

  constructor(private readonly o: GeminiEngineOptions) {}

  availability(mode: VoiceMode) {
    if (mode !== "agent") return { available: false as const, reason: "Gemini only runs the voice agent." };
    const answer = endpoint("geminiLive", this.o.config());
    if ("url" in answer) return { available: true as const };
    return {
      available: false as const,
      reason:
        answer.off === "air_gap"
          ? "The voice agent talks to Gemini, which an air-gapped organization can't reach."
          : "The voice agent is switched off for this organization.",
    };
  }

  async open(init: EngineInit, host: EngineHost): Promise<EngineSession> {
    const gate = this.availability(init.mode);
    if (!gate.available) throw new ApiError("unavailable", gate.reason);
    if (!init.geminiKey) {
      throw new ApiError(
        "unavailable",
        "The voice agent needs a Gemini API key. Add a secret called voice.gemini to this space, or ask an admin to share an organization key.",
      );
    }
    const answer = endpoint("geminiLive", this.o.config());
    if (!("url" in answer)) throw new ApiError("unavailable", "The voice agent is switched off.");
    const session = new GeminiSession(
      init,
      host,
      answer.url,
      this.o.socket ?? ((url) => new WebSocket(url) as unknown as GeminiSocket),
    );
    await session.connect(this.o.setupTimeoutMs ?? SETUP_TIMEOUT_MS);
    return session;
  }
}

class GeminiSession extends EventEmitter implements EngineSession {
  private socket: GeminiSocket | undefined;
  private ready = false;
  private closed = false;
  private muted = false;
  private handle: string | undefined;
  private reconnects = 0;
  private held: Buffer[] = [];
  private heldBytes = 0;
  private userText = "";
  private modelText = "";
  private readonly calls = new Map<string, AbortController>();
  private speakingTimer: ReturnType<typeof setTimeout> | undefined;
  private firstOpen: { resolve(): void; reject(err: Error): void } | undefined;

  constructor(
    private readonly init: EngineInit,
    private readonly host: EngineHost,
    private readonly baseUrl: string,
    private readonly makeSocket: SocketFactory,
  ) {
    super();
  }

  connect(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.firstOpen = undefined;
        this.closeSocket();
        reject(
          new ApiError(
            "unavailable",
            "Gemini didn't answer in time. Check the network and the key, then try again.",
          ),
        );
      }, timeoutMs);
      this.firstOpen = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      this.open();
    });
  }

  /** The key is in the address, as Google's socket takes it, so the address is never logged. */
  private open(): void {
    this.ready = false;
    const url = `${this.baseUrl}?key=${encodeURIComponent(this.init.geminiKey ?? "")}`;
    const socket = this.makeSocket(url);
    this.socket = socket;
    socket.on("open", () => socket.send(JSON.stringify(this.setupMessage())));
    socket.on("message", (data) => {
      if (socket === this.socket) this.receive(typeof data === "string" ? data : data.toString("utf8"));
    });
    socket.on("error", () => {
      // The close event that follows carries the outcome.
    });
    socket.on("close", () => {
      if (socket !== this.socket || this.closed) return;
      this.ready = false;
      if (this.firstOpen) {
        // A close before setup completes is a refusal, not a drop: almost always a bad key.
        const first = this.firstOpen;
        this.firstOpen = undefined;
        first.reject(
          new ApiError(
            "unavailable",
            "Gemini refused the connection. Check that the API key is right and has Live access.",
          ),
        );
        return;
      }
      this.reconnectOrEnd();
    });
  }

  private setupMessage(): object {
    return {
      setup: {
        model: `models/${GEMINI_LIVE_MODEL}`,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: this.init.geminiVoice ?? "Puck" } },
          },
        },
        systemInstruction: { parts: [{ text: buildInstruction("TurnPanel", this.init.geminiVoice) }] },
        tools: [{ functionDeclarations: buildTools() }],
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: false,
            // High at both ends: a short "stop" said over the voice must still count as speech.
            startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
            endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
            prefixPaddingMs: 20,
            silenceDurationMs: 800,
          },
          activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
          turnCoverage: "TURN_INCLUDES_ONLY_ACTIVITY",
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // Keeps a session alive past the fifteen minute cap. The target must stay well above the instruction's size.
        contextWindowCompression: { triggerTokens: 16_000, slidingWindow: { targetTokens: 8_000 } },
        sessionResumption: this.handle ? { handle: this.handle } : {},
      },
    };
  }

  private receive(raw: string): void {
    let msg: Json;
    try {
      msg = JSON.parse(raw) as Json;
    } catch {
      return;
    }
    if ("setupComplete" in msg) {
      this.ready = true;
      this.reconnects = 0;
      this.flushHeld();
      this.host.sink.state("listening");
      this.firstOpen?.resolve();
      this.firstOpen = undefined;
      return;
    }
    const content = obj(msg.serverContent);
    if (content) this.serverContent(content);
    const toolCall = obj(msg.toolCall);
    if (toolCall && Array.isArray(toolCall.functionCalls)) {
      for (const raw of toolCall.functionCalls) {
        const call = obj(raw);
        if (call && typeof call.id === "string" && typeof call.name === "string") {
          this.functionCall(call.id, call.name, obj(call.args) ?? {});
        }
      }
    }
    const cancel = obj(msg.toolCallCancellation);
    if (cancel && Array.isArray(cancel.ids)) {
      for (const id of cancel.ids) if (typeof id === "string") this.abortCall(id);
    }
    if (obj(msg.goAway)) {
      // Come back on our own terms rather than being cut off mid word.
      const old = this.socket;
      this.socket = undefined;
      this.ready = false;
      old?.close();
      this.reconnectOrEnd();
    }
    const update = obj(msg.sessionResumptionUpdate);
    if (update?.resumable === true && typeof update.newHandle === "string" && update.newHandle) {
      this.handle = update.newHandle;
    }
  }

  private serverContent(content: Json): void {
    const turn = obj(content.modelTurn);
    for (const raw of Array.isArray(turn?.parts) ? (turn.parts as unknown[]) : []) {
      const inline = obj(obj(raw)?.inlineData);
      if (inline && typeof inline.data === "string")
        this.audioOut(inline.data, String(inline.mimeType ?? ""));
    }
    const input = obj(content.inputTranscription);
    if (input && typeof input.text === "string") {
      this.userText += input.text;
      this.host.sink.transcript("user", this.userText.trim(), false);
    }
    const output = obj(content.outputTranscription);
    if (output && typeof output.text === "string") {
      this.modelText += output.text;
      this.host.sink.transcript("assistant", this.modelText.trim(), false);
    }
    if (content.interrupted === true) {
      // Gemini stopped generating because the person spoke: drop what is queued on the client.
      this.host.sink.flush();
      this.finishModelText();
      this.backToIdle();
    }
    if (content.turnComplete === true) {
      this.finishUserText();
      this.finishModelText();
    }
  }

  private audioOut(base64: string, mime: string): void {
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length < 2) return;
    const copy = new Int16Array(bytes.length >> 1);
    for (let i = 0; i < copy.length; i++) copy[i] = bytes.readInt16LE(i * 2);
    const rate = Number(/rate=(\d+)/.exec(mime)?.[1] ?? VOICE_DOWN_SAMPLE_RATE);
    const pcm =
      rate === VOICE_DOWN_SAMPLE_RATE
        ? copy
        : floatToInt16(resampleLinear(int16ToFloat(copy), rate, VOICE_DOWN_SAMPLE_RATE));
    this.host.sink.state("speaking");
    this.host.sink.audio(pcm, VOICE_DOWN_SAMPLE_RATE);
    if (this.speakingTimer) clearTimeout(this.speakingTimer);
    this.speakingTimer = setTimeout(() => this.backToIdle(), SPEAKING_TAIL_MS);
  }

  private backToIdle(): void {
    if (this.speakingTimer) clearTimeout(this.speakingTimer);
    this.speakingTimer = undefined;
    if (!this.closed) this.host.sink.state(this.calls.size > 0 ? "thinking" : "listening");
  }

  private finishUserText(): void {
    const text = this.userText.trim();
    this.userText = "";
    if (text) this.host.sink.transcript("user", text, true);
  }

  private finishModelText(): void {
    const text = this.modelText.trim();
    this.modelText = "";
    if (text) this.host.sink.transcript("assistant", text, true);
  }

  // ---- Tool calls -----------------------------------------------------------------------------------

  private functionCall(id: string, name: string, args: Json): void {
    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (name === ASIDE_TOOL) {
      const kind = ASIDE_KINDS.includes(args.kind as AsideKind) ? (args.kind as AsideKind) : "social";
      this.aside(id, kind);
      return;
    }
    if (name !== ASK_TOOL || !text) {
      this.respond(id, name, { handled_locally: true }, "INTERRUPT", false);
      return;
    }
    this.finishUserText();
    const quiet = args.quiet === true;
    const controller = new AbortController();
    // A new request replaces the one running: the person asked for something different.
    for (const other of [...this.calls.keys()]) this.abortCall(other);
    this.calls.set(id, controller);
    this.host.sink.state("thinking");
    if (quiet) this.respond(id, name, { note: QUIET_ACK }, "WHEN_IDLE", true);
    this.host
      .delegate(
        text,
        (note) => {
          if (!quiet && !controller.signal.aborted) this.respond(id, name, { note }, "WHEN_IDLE", true);
        },
        controller.signal,
      )
      .then((answer) => {
        if (!controller.signal.aborted) this.respond(id, name, { result: answer }, "WHEN_IDLE", false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        this.respond(id, name, { error: message }, "WHEN_IDLE", false);
      })
      .finally(() => {
        this.calls.delete(id);
        if (!this.speakingTimer) this.backToIdle();
      });
  }

  /** An aside reaches nothing: the host answers it at once and acts on its kind. */
  private aside(id: string, kind: AsideKind): void {
    if (kind === "stop") {
      for (const other of [...this.calls.keys()]) this.abortCall(other);
      this.host.sink.flush();
    }
    // Silent kinds are answered without a spoken reply; the rest let Gemini answer in one short line.
    const silent = kind === "noise" || kind === "fragment" || kind === "wait" || kind === "stop";
    this.respond(id, ASIDE_TOOL, { ok: true }, silent ? "SILENT" : "WHEN_IDLE", false);
    this.finishUserText();
  }

  private abortCall(id: string): void {
    this.calls.get(id)?.abort();
    this.calls.delete(id);
  }

  private respond(
    id: string,
    name: string,
    response: Json,
    scheduling: "SILENT" | "WHEN_IDLE" | "INTERRUPT",
    willContinue: boolean,
  ): void {
    // `scheduling` and `willContinue` sit beside `response`: inside it, the model would read them as part of the answer.
    this.send({ toolResponse: { functionResponses: [{ id, name, response, scheduling, willContinue }] } });
  }

  // ---- EngineSession -----------------------------------------------------------------------------------

  pushAudio(pcm: Int16Array): void {
    if (this.closed || this.muted || pcm.length === 0) return;
    const bytes = Buffer.alloc(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) bytes.writeInt16LE(pcm[i] ?? 0, i * 2);
    if (!this.ready) {
      this.held.push(bytes);
      this.heldBytes += bytes.length;
      while (this.heldBytes > MAX_HELD_BYTES && this.held.length > 1)
        this.heldBytes -= (this.held.shift() as Buffer).length;
      return;
    }
    this.sendAudio(bytes);
  }

  private sendAudio(bytes: Buffer): void {
    this.send({ realtimeInput: { audio: { mimeType: MIC_MIME, data: bytes.toString("base64") } } });
  }

  private flushHeld(): void {
    const held = this.held;
    this.held = [];
    this.heldBytes = 0;
    for (const b of held) this.sendAudio(b);
  }

  /** Gemini has no text to speak from here: replies reach it only as results of its own calls. */
  speak(_text: string): void {}

  interrupt(): void {
    // Gemini hears the person itself and stops on its own; this drops what the client still has queued.
    this.host.sink.flush();
  }

  commit(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  turnEnded(): void {}

  private send(frame: object): void {
    const socket = this.socket;
    // 1 is OPEN in every WebSocket implementation.
    if (socket?.readyState !== 1 || !this.ready) return;
    socket.send(JSON.stringify(frame));
  }

  private reconnectOrEnd(): void {
    if (this.closed) return;
    if (this.reconnects >= MAX_RECONNECTS) {
      this.host.sink.error(
        "disconnected",
        "The connection to Gemini dropped and didn't come back. Start the voice agent again.",
      );
      this.host.sink.ended("disconnected");
      return;
    }
    this.reconnects++;
    // Calls die with their socket, so what was running is abandoned; the job keeps working on it.
    for (const id of [...this.calls.keys()]) this.abortCall(id);
    this.open();
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = undefined;
    try {
      socket?.close();
    } catch {
      // Already gone.
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const id of [...this.calls.keys()]) this.abortCall(id);
    if (this.speakingTimer) clearTimeout(this.speakingTimer);
    this.firstOpen?.reject(new ApiError("unavailable", "The voice session was stopped."));
    this.firstOpen = undefined;
    this.closeSocket();
  }
}
