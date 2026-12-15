import { EventEmitter } from "node:events";
import { ApiError } from "@turnpanel/api";
import { VOICE_DOWN_SAMPLE_RATE, VOICE_UP_SAMPLE_RATE, type VoiceMode } from "@turnpanel/api/voice-live";
import { endpoint, type ServerConfig } from "@turnpanel/config";
import { WebSocket } from "ws";
import { ASK_TOOL, buildInstruction, buildTools, STOP_TOOL } from "./gemini-persona.js";
import { floatToInt16, int16ToFloat, resampleLinear } from "./pcm.js";
import type { EngineHost, EngineInit, EngineSession, VoiceEngine } from "./types.js";

/**
 * Gemini Live as the talker (voice.md section 4), reached over a WebSocket from the server, so the key never
 * reaches the browser. Gemini hears the person and speaks. Whatever is work
 * goes to the job through `host.delegate`; what the job answers is handed back as the result of the call.
 */
export const GEMINI_LIVE_MODEL = "gemini-3.8-live";
const MIC_MIME = `audio/pcm;rate=${VOICE_UP_SAMPLE_RATE}`;
/** Gemini ends a connection after about ten minutes and says so; we come back with the handle it gave us. */
const MAX_RECONNECTS = 3;
const SETUP_TIMEOUT_MS = 15_000;
/** Speaking state lingers this long after the last audio, so it doesn't flicker between sentences. */
const SPEAKING_TAIL_MS = 500;
const ACKNOWLEDGEMENT_DELAY_MS = 1200;
const SILENCE_MS = 30_000;
const FINAL_LINE_TIMEOUT_MS = 10_000;
/** Microphone audio held while the socket is (re)connecting: about two seconds. */
const MAX_HELD_BYTES = VOICE_UP_SAMPLE_RATE * 2 * 2;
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
  // A result may arrive before the first audio of its acknowledgement. Keep the two turns separate.
  private acknowledgementPending = false;
  private canSpeak = false;
  private outputTurn = false;
  private discardUntilEnd = false;
  private freshSpeech = false;
  private reportsActivity = false;
  private interrupted = false;
  private modelText = "";
  private readonly calls = new Map<string, AbortController>();
  private finalLine = false;
  private userSpeaking = false;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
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
    const audio = {
      model: `models/${GEMINI_LIVE_MODEL}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: this.init.geminiVoice ?? "Puck" } },
        },
      },
    };
    if (this.init.preview) return { setup: audio };
    return {
      setup: {
        ...audio,
        systemInstruction: { parts: [{ text: buildInstruction("TurnPanel", this.init.geminiVoice) }] },
        tools: [{ functionDeclarations: buildTools() }],
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: false,
            // Give the speaker room to pause and ignore short bursts of background noise.
            startOfSpeechSensitivity: "START_SENSITIVITY_LOW",
            endOfSpeechSensitivity: "END_SENSITIVITY_LOW",
            prefixPaddingMs: 180,
            silenceDurationMs: 800,
          },
          activityHandling: "NO_INTERRUPTION",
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
      this.reportsActivity = false;
      this.canSpeak = false;
      this.outputTurn = false;
      this.discardUntilEnd = false;
      this.interrupted = false;
      this.freshSpeech = false;
      this.reconnects = 0;
      if (this.init.preview) {
        this.sayFinalLine(
          "Say exactly this in a warm, conversational voice: Hi there! What would you like to work on today?",
        );
      } else {
        this.flushHeld();
        this.host.sink.state("listening");
        this.resetSilence();
      }
      this.firstOpen?.resolve();
      this.firstOpen = undefined;
      return;
    }
    if (this.finalLine) {
      // The closing line is voice-only. Never treat it as a request to the job.
      const content = obj(msg.serverContent);
      if (content) this.serverContent(content);
      return;
    }
    // Transcripts can arrive after a function call. Prefer the start of speech when the socket reports it.
    const activity = obj(msg.voiceActivity)?.type;
    if (activity === "ACTIVITY_START") {
      this.userSpeaking = !this.muted;
      this.reportsActivity = true;
      if (!this.muted) this.beginUtterance();
    } else if (activity === "ACTIVITY_END") {
      this.userSpeaking = false;
      this.resetSilence();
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

  private resetSilence(): void {
    if (this.finalLine) return;
    clearTimeout(this.silenceTimer);
    if (this.closed || !this.ready || this.userSpeaking || this.outputTurn || this.calls.size) return;
    this.silenceTimer = setTimeout(() => {
      this.sayFinalLine(
        "The voice session is ending. Say only this in the person’s language: “Goodbye! Feel free to call me again if you need anything.” Do not call any tools.",
      );
    }, SILENCE_MS);
  }

  private sayFinalLine(text: string): void {
    this.finalLine = true;
    this.canSpeak = true;
    this.freshSpeech = false;
    this.silenceTimer = setTimeout(() => this.finishFinalLine(), FINAL_LINE_TIMEOUT_MS);
    this.send({ realtimeInput: { text } });
  }

  private finishFinalLine(): void {
    if (this.closed) return;
    clearTimeout(this.silenceTimer);
    this.host.sink.ended("idle");
    void this.close();
  }

  private beginUtterance(): void {
    this.resetSilence();
    this.acknowledgementPending = false;
    this.canSpeak = true;
    this.freshSpeech = true;
  }

  private serverContent(content: Json): void {
    const input = obj(content.inputTranscription);
    if (!this.finalLine && input && typeof input.text === "string") {
      if (!this.reportsActivity && !this.muted && input.text.trim()) this.beginUtterance();
      this.userText += input.text;
      this.host.sink.transcript("user", this.userText.trim(), false);
    }
    const turn = obj(content.modelTurn);
    const acceptOutput =
      !this.discardUntilEnd && (this.acknowledgementPending || this.canSpeak || this.outputTurn);
    for (const raw of Array.isArray(turn?.parts) ? (turn.parts as unknown[]) : []) {
      const inline = obj(obj(raw)?.inlineData);
      if (inline && typeof inline.data === "string" && acceptOutput) {
        if (!this.outputTurn) {
          if (this.acknowledgementPending) this.acknowledgementPending = false;
          else this.canSpeak = false;
          this.outputTurn = true;
          this.resetSilence();
        }
        this.audioOut(inline.data, String(inline.mimeType ?? ""));
      }
    }
    const output = obj(content.outputTranscription);
    if (acceptOutput && output && typeof output.text === "string") {
      this.modelText += output.text;
      this.host.sink.transcript("assistant", this.modelText.trim(), false);
    }
    if (content.interrupted === true) {
      this.interrupted = true;
      // Only the person's Interrupt action may discard audio already sent to the speaker.
      this.outputTurn = false;
      this.finishModelText();
      this.backToIdle();
    }
    if (content.turnComplete === true) {
      this.outputTurn = false;
      this.discardUntilEnd = false;
      // The interrupted reply can end after the next utterance has already begun.
      if (!this.interrupted) {
        this.freshSpeech = false;
        this.finishUserText();
      }
      this.interrupted = false;
      this.finishModelText();
      if (this.finalLine) this.finishFinalLine();
      else this.resetSilence();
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
    // A tool response can prompt another function call. It cannot authorize another request.
    if (!this.freshSpeech) {
      this.respond(id, name, { ignored: true }, "SILENT");
      return;
    }
    this.freshSpeech = false;
    this.canSpeak = false;
    const text = typeof args.text === "string" ? args.text.trim() : "";
    this.finishUserText();
    if (name === STOP_TOOL) {
      if (this.calls.size) {
        for (const other of [...this.calls.keys()]) this.abortCall(other);
        this.interrupt();
      }
      this.respond(id, name, { ok: true }, "SILENT");
      return;
    }
    if (name !== ASK_TOOL || !text) {
      this.respond(id, name, { ignored: true }, "SILENT");
      return;
    }
    const controller = new AbortController();
    // A new request replaces the one running: the person asked for something different.
    for (const other of [...this.calls.keys()]) this.abortCall(other);
    this.calls.set(id, controller);
    this.resetSilence();
    this.host.sink.state("thinking");
    // One acknowledgement per slow request. Progress events never schedule speech.
    const acknowledge = setTimeout(() => {
      if (this.freshSpeech || this.outputTurn || this.discardUntilEnd || !this.ready) return;
      this.acknowledgementPending = true;
      this.respond(id, name, { pending: true }, "WHEN_IDLE", true);
    }, ACKNOWLEDGEMENT_DELAY_MS);
    controller.signal.addEventListener("abort", () => clearTimeout(acknowledge), { once: true });
    this.host
      .delegate(text, () => {}, controller.signal)
      .then((answer) => {
        if (!controller.signal.aborted) this.respond(id, name, { result: answer }, "WHEN_IDLE");
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        this.respond(id, name, { error: message }, "WHEN_IDLE");
      })
      .finally(() => {
        clearTimeout(acknowledge);
        this.calls.delete(id);
        this.resetSilence();
        if (!this.speakingTimer) this.backToIdle();
      });
  }

  private abortCall(id: string): void {
    if (this.calls.has(id)) this.acknowledgementPending = false;
    this.calls.get(id)?.abort();
    this.calls.delete(id);
    this.resetSilence();
  }

  private respond(
    id: string,
    name: string,
    response: Json,
    scheduling: "SILENT" | "WHEN_IDLE",
    willContinue = false,
  ): void {
    if (scheduling === "WHEN_IDLE" && !willContinue) this.canSpeak = true;
    this.send({
      toolResponse: { functionResponses: [{ id, name, response, scheduling, willContinue }] },
    });
  }

  // ---- EngineSession -----------------------------------------------------------------------------------

  pushAudio(pcm: Int16Array): void {
    if (this.closed || this.finalLine || this.muted || pcm.length === 0) return;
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
    if (this.finalLine) {
      this.finishFinalLine();
      return;
    }
    this.acknowledgementPending = false;
    // Interrupt only the current audio. A final answer may already be waiting behind it.
    if (this.outputTurn) this.discardUntilEnd = true;
    this.outputTurn = false;
    this.modelText = "";
    this.backToIdle();
    this.resetSilence();
    this.host.sink.flush();
  }

  commit(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.freshSpeech = false;
      this.userSpeaking = false;
      this.resetSilence();
    }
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
    if (this.finalLine) {
      this.finishFinalLine();
      return;
    }
    clearTimeout(this.silenceTimer);
    this.userSpeaking = false;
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
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.silenceTimer);
    for (const id of [...this.calls.keys()]) this.abortCall(id);
    if (this.speakingTimer) clearTimeout(this.speakingTimer);
    this.firstOpen?.reject(new ApiError("unavailable", "The voice session was stopped."));
    this.firstOpen = undefined;
    this.closeSocket();
  }
}
