/** In-memory stream, actual service, worker and UI scheduling. No audio device or network. */
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { Broker } from "../../apps/server/src/broker/broker.js";
import { Database } from "../../apps/server/src/storage/database.js";
import { Hub } from "../../apps/server/src/stream/hub.js";
import { StreamServer } from "../../apps/server/src/stream/server.js";
import { FakeFacts, MemoryAudit, session } from "../../apps/server/src/testing/fakes.js";
import { createVoice } from "../../apps/server/src/voice/index.js";
import { VoiceClient } from "../../apps/ui/src/voice/client.js";
import type { PlaybackContext, PlaybackNode } from "../../apps/ui/src/voice/playback.js";
import { loadServerConfig } from "../../packages/config/src/index.js";

const root = fileURLToPath(new URL(".", import.meta.url));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = (f: () => boolean) => vi.waitFor(() => expect(f()).toBe(true), { interval: 10, timeout: 8000 });

it.skipIf(!existsSync(join(root, "weights/onnx/soprano_decoder.onnx")))(
  "traces rapid overlapping Director requests from microphone through playable audio and stops only voice",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "voice-wire-"));
    const hub = new Hub();
    const cluster = Database.openMemory("cluster");
    cluster.run(
      "insert into workspace (id, name, created_at) values ('wsp_1', 'Example', '2026-10-25T00:00:00Z')",
    );
    const principal = session("usr_sam");
    const personId = "usr_sam",
      spaceId = "spc_alpha",
      jobId = "job_voice";
    const director = { available: true, enabled: true, state: "idle", spaceId, jobId };
    const notification = {
      id: "ntf_test",
      personId,
      type: "needs_you",
      kind: "job.needs_approval",
      priority: "urgent",
      spaceId: "spc_other",
      title: "Private alert",
      body: null,
      link: { route: "/inbox" },
      source: { kind: "job", id: "job_1" },
      request: { kind: "approval", jobId: "job_1", requestId: "ntf_test", summary: null, options: [] },
      createdAt: new Date().toISOString(),
      readAt: null,
    };
    const modelAt: number[] = [];
    let seq = 0,
      count = 0;
    const emit = (kind: string, data: Record<string, unknown>) =>
      hub.publish(`job:${jobId}`, { kind, data, seq: ++seq, turnId: "turn_voice", jobId, spaceId });
    const voice = createVoice({
      config: () =>
        loadServerConfig({
          platform: "linux",
          home: "/home/sam",
          env: {
            TURNPANEL_VOICE_DEBUG: "on",
            TURNPANEL_DATA_DIR: dir,
            TURNPANEL_LOCAL_VOICE_WORKER: join(root, "run.sh"),
          },
        }),
      hub,
      cluster,
      audit: new MemoryAudit(),
      credentials: { gemini: () => undefined },
      registry: {
        call: async ({ tool }: { tool: string }) =>
          tool === "director.get"
            ? director
            : tool === "notifications.list"
              ? { items: [notification] }
              : { quietHours: null },
      } as never,
      jobs: {
        start: async () => jobId,
        history: async () => [],
        stop: async () => {
          throw Error("must not stop the job");
        },
        watch: (_, cb) => hub.subscribe(`job:${jobId}`, (e) => cb(e as never)),
        send: async (_p, _s, _j, text) => {
          const messageId = `msg_person${++count}`;
          if (count === 1) emit("turn.started", { messageId });
          emit(count === 1 ? "message.user" : "steer.user", { messageId, text });
          emit("system.note", { kind: "voice.spoken", messageId, noteId: `msg_note${count}` });
          if (count === 2) emit("tool.started", { name: "lookup", category: "read" });
          return count === 1 ? "turn" : "steer";
        },
      },
    });
    voice.settings.setPerson(personId, { localSpeech: "soprano" });
    const stream = new StreamServer({
      hub,
      broker: new Broker(new FakeFacts().person(personId, "admin").director(spaceId, personId)),
      voice: voice.stream,
      locateJob: () => spaceId,
      replayJob: () => [],
    });
    let block!: (b: Float32Array) => void;
    let released = false;
    const starts: { at: number; stop: boolean; samples: Float32Array }[] = [];
    const ctx: PlaybackContext = {
      get currentTime() {
        return performance.now() / 1000;
      },
      destination: {},
      createBuffer: (_, n) => {
        const f = new Float32Array(n);
        return { getChannelData: () => f };
      },
      createBufferSource() {
        let entry: (typeof starts)[number], timer: ReturnType<typeof setTimeout>;
        const source: PlaybackNode = {
          buffer: null,
          onended: null,
          connect() {},
          start(when) {
            const samples = (source.buffer as { getChannelData(c: number): Float32Array }).getChannelData(0);
            entry = { at: when * 1000, stop: false, samples };
            starts.push(entry);
            timer = setTimeout(
              () => source.onended?.(new Event("ended")),
              Math.max(0, entry.at - performance.now()) + samples.length / 24,
            );
          },
          stop() {
            entry.stop = true;
            clearTimeout(timer);
          },
        };
        return source;
      },
    };
    const client = new VoiceClient({
      automaticInterruption: true,
      startSession: (i) => voice.sessions.start(principal, spaceId, i),
      stopSession: (id) => voice.sessions.stop(id, personId),
      open(topic, h) {
        const id = "odd";
        const conn = stream.connect(
          {
            send: (s) => {
              const msg = JSON.parse(s);
              if (msg.op === "event") queueMicrotask(() => h.onEvent(msg.event));
            },
            sendBinary: (b) => queueMicrotask(() => h.onBinary(b, id)),
            close() {},
          },
          principal,
        );
        conn.handle(JSON.stringify({ op: "sub", id, topic }));
        return {
          id,
          sendBinary: (b) => conn.handle(b),
          input: (input) => conn.handle(JSON.stringify({ op: "input", sub: id, input })),
          close: () => stream.disconnect(conn),
        };
      },
      openMic: async (cb) => {
        block = cb;
        return {
          sampleRate: 16000,
          context: ctx as AudioContext,
          stop: () => {
            released = true;
          },
        };
      },
      playbackFor: () => ctx,
    });
    try {
      await client.start({ mode: "agent", director: true, engine: "local", spaceId, jobId });
      expect(client.getSnapshot().phase).toBe("live");
      client.directorOptions(null, true);
      // A real Inbox cue supplies a varied, recognized waveform to loop into the fake mic.
      hub.publish("workspace:notifications", { type: "notification.created", personId, notification });
      // Cold model loading can contend with other test workers. It is outside the timed turns.
      await vi.waitFor(
        () => {
          expect(starts.length).toBeGreaterThan(5);
          expect(client.getSnapshot().state).not.toBe("speaking");
        },
        { interval: 20, timeout: 25000 },
      );
      expect(client.getSnapshot().review).toBe("/inbox");
      expect(
        client
          .getSnapshot()
          .lines.some((line) => line.text === "A job needs your approval. Please review it on screen."),
      ).toBe(true);
      const signal = Float32Array.from(starts.flatMap((s) => Array.from(s.samples)));
      const mic = Float32Array.from(
        { length: Math.floor((signal.length * 2) / 3) },
        (_, i) => signal[Math.floor(i * 1.5)] ?? 0,
      );
      // Residual echo below the interruption level must stay behind the
      // playback guard, even though the recognizer can understand the cue.
      for (let j = 0; j < mic.length; j += 320) block(mic.slice(j, j + 320).map((v) => v * 0.03));
      for (let j = 0; j < 50; j++) block(new Float32Array(320));
      expect(starts.every((s) => !s.stop)).toBe(true);
      expect(count).toBe(0);
      const latencies = [];
      const synthesis = [];
      for (let i = 1; i <= 3; i++) {
        const before = starts.length;
        // Lead-in models talking over an alert or reply and triggers the real onset detector.
        for (let j = 0; j < 12; j++)
          block(Float32Array.from({ length: 320 }, (_, k) => 0.12 * Math.sin(k / 10)));
        for (let j = 0; j < mic.length; j += 320) block(mic.slice(j, j + 320));
        const end = performance.now();
        // Pace the silence gate so wall time includes the actual endpoint wait.
        for (let j = 0; j < 43; j++) {
          await wait(20);
          block(new Float32Array(320));
        }
        await until(() => count === i);
        // Scripted harness responses. A tool alone and a slow steer must both stay silent.
        if (i === 3) await wait(850);
        expect(starts).toHaveLength(before);
        const line = ["I will check the build.", "The build passed.", "Two jobs are running."][i - 1];
        modelAt.push(performance.now());
        emit("message.delta", { messageId: `reply${i}`, text: line });

        await until(
          () =>
            starts.length > before &&
            starts.slice(before).some((s) => s.samples.some((x) => Math.abs(x) > 0.01)),
        );
        const first = starts.slice(before).find((s) => !s.stop && s.samples.some((x) => Math.abs(x) > 0.01));
        expect(first).toBeDefined();
        synthesis.push(Math.round((first?.at ?? 0) - (modelAt[i - 1] ?? 0)));
        latencies.push(Math.round((first?.at ?? 0) - end));
        expect(starts[before - 1]?.stop).toBe(true);
        await wait(Math.max(0, (first?.at ?? 0) - performance.now() + 25));
      }
      console.info("scripted input end / model delta to first scheduled speech ms", latencies, synthesis);
      expect(latencies.every((ms) => ms > 0 && ms < 3000)).toBe(true);
      emit("message.assistant", { messageId: "reply1", text: "I will check the build." });
      emit("message.assistant", { messageId: "combined", text: "The build passed." });
      await until(() => client.getSnapshot().lines.some((l) => l.text === "The build passed."));
      await until(() => client.getSnapshot().state !== "speaking");
      const boundary = starts.length;
      emit("message.assistant", { messageId: "fixture", text: "Please end the voice session." });
      await until(() => starts.length > boundary && client.getSnapshot().state !== "speaking");
      const goodbye = Float32Array.from(starts.slice(boundary).flatMap((s) => Array.from(s.samples)));
      const stopSignal = Float32Array.from(
        { length: Math.floor((goodbye.length * 2) / 3) },
        (_, i) => goodbye[Math.floor(i * 1.5)] ?? 0,
      );
      client.interrupt();
      // Model the microphone blocks during the 300 ms playback tail before the next command.
      for (let j = 0; j < 15; j++) {
        await wait(20);
        block(new Float32Array(320));
      }
      for (let j = 0; j < stopSignal.length; j += 320) block(stopSignal.slice(j, j + 320));
      for (let j = 0; j < 50; j++) block(new Float32Array(320));
      await until(() => released || count > 3);
      expect(count).toBe(3);
      expect(client.getSnapshot().phase).toBe("ended");
      expect(released).toBe(true);
      expect(client.getSnapshot().playing).toBe(false);
      await wait(40);
      const data = await readFile(join(dir, "voice-debug.jsonl"), "utf8");
      const rows = data
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l));
      expect(data).not.toMatch(/Private alert|check the build|approval is waiting|needs your approval/i);
      for (const stage of [
        "mic.open",
        "speech.end",
        "speech.check",
        "asr.result",
        "director.send",
        "turn.started",
        "message.delta",
        "part.send",
        "worker.start",
        "chunk.emit",
        "chunk.sent",
        "play.enqueue",
        "play.start",
        "play.drop",
        "barge.detect",
        "cancel.receive.server",
        "cancel.receive",
        "alert.speak",
        "session.goodbye",
      ])
        expect(
          rows.some((r) => r.stage === stage),
          stage,
        ).toBe(true);
      expect(rows.filter((r) => r.stage === "speech.check").map((r) => r.speech)).toEqual([
        true,
        true,
        true,
        true,
      ]);
      const played = rows.filter((r) => r.stage === "play.start");
      expect(played.every((r) => r.checksum === r.clientChecksum && r.line && r.chunk)).toBe(true);
      for (let i = 1; i <= 3; i++)
        expect(
          played.some((r) => r.personMessageId === `msg_person${i}` && r.messageId === `reply${i}`),
        ).toBe(true);
      expect(rows.some((r) => r.stage === "chunk.drop" && r.reason !== "cancel")).toBe(false);
    } finally {
      await client.stop();
      stream.closeAll();
      await voice.stop();
      cluster.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  40000,
);
