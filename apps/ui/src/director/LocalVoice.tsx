import {
  ArrowUpTrayIcon,
  MicrophoneIcon,
  PaperAirplaneIcon,
  SpeakerWaveIcon,
  StopIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useApi, useStream } from "../api/hooks";
import { applyOutputDevice, loadPreferredDeviceId } from "../voice/audio-devices";
import { type Mic, micErrorMessage, openMicrophone } from "../voice/mic";
import { floatToInt16, StreamResampler } from "../voice/pcm";
import { Playback } from "../voice/playback";
import { localSpeech } from "./local-speech";
import "./local-voice.css";

type Send = (text: string, signal: AbortSignal) => Promise<string>;
export function LocalVoice({
  space,
  jobId,
  send,
  close,
}: {
  space: string;
  jobId: string;
  send: Send;
  close: () => void;
}) {
  const api = useApi(),
    stream = useStream();
  const [phase, setPhase] = useState("Ready"),
    [text, setText] = useState(""),
    [voice, setVoice] = useState<"male" | "female">("female"),
    [error, setError] = useState(""),
    [stat, setStat] = useState(""),
    [reply, setReply] = useState(""),
    [seconds, setSeconds] = useState(0);
  const mic = useRef<Mic | null>(null),
    audio = useRef<AudioContext | null>(null),
    player = useRef<Playback | null>(null),
    task = useRef(new AbortController()),
    parts = useRef<Float32Array[]>([]),
    file = useRef<HTMLInputElement>(null),
    meter = useRef<HTMLDivElement>(null),
    sent = useRef(""),
    count = useRef(0);
  function cancel() {
    task.current.abort();
    mic.current?.stop();
    mic.current = null;
    parts.current = [];
    player.current?.flush();
    player.current = null;
    void audio.current?.close().catch(() => {});
    audio.current = null;
  }
  function reset() {
    cancel();
    setPhase("Ready");
    setError("");
    setStat("");
    setSeconds(0);
    meter.current?.style.setProperty("--amp", "0");
  }
  function begin() {
    reset();
    task.current = new AbortController();
    return task.current.signal;
  }
  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      cancel();
    };
  }, []);
  function fail(signal: AbortSignal, e: unknown) {
    if (signal.aborted) return;
    reset();
    setError(e instanceof Error ? e.message : "Voice failed. Try again.");
  }
  async function transcribe(samples: Float32Array, rate: number, signal: AbortSignal) {
    if (signal.aborted) return;
    if (samples.length / rate > 35.001) throw new Error("Choose a clip up to 35 seconds long.");
    setPhase("Transcribing");
    const pcm = floatToInt16(new StreamResampler(rate, 16000).process(samples));
    if (pcm.length < 3200) throw new Error("That was too short. Record a full sentence.");
    const start = performance.now();
    const transcript = await localSpeech(api, stream, space, jobId, signal, { pcm });
    if (signal.aborted) return;
    if (!transcript) throw new Error("No speech detected. Try speaking closer to the microphone.");
    sent.current = "";
    setText(transcript);
    setReply("");
    setStat(`${Math.round(performance.now() - start)} ms · ${(pcm.length / 16000).toFixed(1)} s of audio`);
    setPhase("Review");
  }
  async function record() {
    const signal = begin();
    setPhase("Opening microphone");
    count.current = 0;
    try {
      const device = await openMicrophone((block) => {
        if (!mic.current || signal.aborted) return;
        const rate = mic.current.sampleRate;
        const piece = block.slice(0, 35 * rate - count.current);
        parts.current.push(piece);
        count.current += piece.length;
        const rms = Math.sqrt(piece.reduce((a, b) => a + b * b, 0) / piece.length);
        meter.current?.style.setProperty("--amp", String(Math.min(1, rms * 11)));
        setSeconds(Math.floor(count.current / rate));
        if (count.current >= 35 * rate) finish();
      });
      if (signal.aborted) {
        device.stop();
        return;
      }
      mic.current = device;
      setPhase("Recording");
    } catch (e) {
      fail(signal, new Error(micErrorMessage(e)));
    }
  }
  function finish() {
    const m = mic.current;
    if (!m) return;
    const signal = task.current.signal;
    mic.current = null;
    m.stop();
    const x = new Float32Array(count.current);
    let at = 0;
    for (const a of parts.current) {
      x.set(a, at);
      at += a.length;
    }
    parts.current = [];
    meter.current?.style.setProperty("--amp", "0");
    void transcribe(x, m.sampleRate, signal).catch((e) => fail(signal, e));
  }
  async function read(f: File) {
    const signal = begin();
    setPhase("Loading audio");
    try {
      if (f.size > 12 * 1024 * 1024) throw new Error("Choose a file under 12 MB.");
      const ctx = new AudioContext({ sampleRate: 16000 });
      audio.current = ctx;
      const body = await f.arrayBuffer();
      const data = await ctx.decodeAudioData(body);
      await ctx.close();
      if (signal.aborted) return;
      audio.current = null;
      const mono = new Float32Array(data.length);
      for (let c = 0; c < data.numberOfChannels; c++) {
        const a = data.getChannelData(c);
        for (let i = 0; i < a.length; i++) mono[i] = (mono[i] ?? 0) + (a[i] ?? 0) / data.numberOfChannels;
      }
      await transcribe(mono, data.sampleRate, signal);
    } catch (e) {
      fail(signal, e);
    }
  }
  async function speak(value: string, deliver = false) {
    const signal = begin();
    setPhase(deliver ? "Waiting for Director" : "Preparing voice");
    try {
      const ctx = new AudioContext();
      audio.current = ctx;
      await ctx.resume();
      await applyOutputDevice(ctx, loadPreferredDeviceId("output"));
      if (signal.aborted) return;
      if (deliver) {
        sent.current = value;
        setReply("");
        value = await send(value, signal);
        if (signal.aborted) return;
        setReply(value);
        setPhase("Preparing voice");
      }
      const start = performance.now();
      let done = false,
        first = true;
      const end = () => {
        if (!signal.aborted) {
          setPhase("Ready");
          void ctx.close();
          audio.current = null;
        }
      };
      const pl = new Playback(ctx, (playing) => {
        if (!playing && done) end();
      });
      player.current = pl;
      await localSpeech(api, stream, space, jobId, signal, {
        text: value,
        voice,
        play(pcm) {
          pl.enqueue(pcm, 24000);
          if (first) {
            first = false;
            setPhase("Speaking");
            setStat(`${Math.round(performance.now() - start)} ms to first audio chunk`);
          }
        },
      });
      if (signal.aborted) return;
      done = true;
      if (!pl.playing) end();
    } catch (e) {
      fail(signal, e);
    }
  }
  const recording = phase === "Recording",
    busy = !["Ready", "Review"].includes(phase),
    draft = text.trim();
  return (
    <section className="lv" aria-label="Local Director voice">
      <header>
        <strong>
          Director <span>/</span> Local voice
        </strong>
        <button type="button" aria-label="Close local voice" onClick={close}>
          <XMarkIcon />
        </button>
      </header>
      <div className="lv-body">
        <div className="lv-meter" ref={meter} data-state={phase} aria-hidden="true">
          {Array.from({ length: 53 }, (_, i) => (
            <i
              key={i}
              style={{
                height:
                  10 +
                  Math.sin(i * 0.38) ** 2 * Math.sin((Math.PI * i) / 52) * 68 +
                  Math.cos(i * 2.65) * 4 +
                  "%",
                animationDelay: `${-i * 0.09}s`,
              }}
            />
          ))}
        </div>
        <div className="lv-status" role="status">
          {phase}
          {recording ? ` · ${seconds} / 35 s` : ""}
        </div>
        <div className="lv-controls">
          <button type="button" className="lv-main" onClick={recording ? finish : busy ? reset : record}>
            {busy ? <StopIcon /> : <MicrophoneIcon />}
            {recording
              ? "Finish recording"
              : phase === "Waiting for Director"
                ? "Stop waiting"
                : busy
                  ? "Stop"
                  : "Record"}
          </button>
          {recording ? (
            <button type="button" onClick={reset}>
              Discard
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={() => file.current?.click()}>
              <ArrowUpTrayIcon />
              Upload
            </button>
          )}
          <input
            hidden
            ref={file}
            type="file"
            accept="audio/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void read(f);
            }}
          />
        </div>
        {error && <p role="alert">{error}</p>}
        <label className="lv-label" htmlFor="local-draft">
          Transcript <span>{stat || "English · up to 35 seconds"}</span>
        </label>
        <textarea
          id="local-draft"
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
          placeholder="Record a message or type here to test playback."
        />
        {reply && (
          <p className="lv-reply">
            <b>Director</b> {reply}
          </p>
        )}
        <div className="lv-foot">
          <select
            aria-label="Playback voice"
            value={voice}
            onChange={(e) => setVoice(e.target.value === "male" ? "male" : "female")}
            disabled={busy}
          >
            <option value="female">Caramel · Female</option>
            <option value="male">Caramel · Male</option>
          </select>
          <button type="button" disabled={busy || !draft || draft.length > 240} onClick={() => speak(draft)}>
            <SpeakerWaveIcon />
            Read back
          </button>

          <button
            type="button"
            className="lv-main"
            disabled={busy || !draft || sent.current === draft}
            onClick={() => speak(draft, true)}
          >
            <PaperAirplaneIcon />
            Send to Director
          </button>
        </div>
        {draft.length > 240 && <p>Shorten to 240 characters for readback.</p>}
        <p className="lv-note">
          Your TurnPanel server processes audio. Review the text before sending. Closing voice leaves Director
          running.
        </p>
      </div>
    </section>
  );
}
