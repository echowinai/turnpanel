// Exercise the compiled service and installed models without a microphone or a live job.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Hub } from "../../apps/server/dist/stream/hub.js";
import { LocalEngine } from "../../apps/server/dist/voice/local-engine.js";
import { VoiceServiceImpl } from "../../apps/server/dist/voice/service.js";

const local = new LocalEngine(fileURLToPath(new URL("run.sh", import.meta.url)));
const hub = new Hub();
const personId = "usr_sam";
const spaceId = "spc_director";
const jobId = "job_director";
const sent = [];
const audio = [];
const errors = [];
let state = "listening";
const service = new VoiceServiceImpl({
  local,
  hub,
  settings: { modes: () => ({ agent: true }), person: () => ({ language: "en", localSpeech: "soprano" }) },
  registry: {
    call: async ({ tool }) => {
      assert.equal(tool, "director.get");
      return { available: true, enabled: true, state: "idle", spaceId, jobId };
    },
  },
  jobs: {
    history: async () => [],
    watch: (id, listener) => hub.subscribe(`job:${id}`, listener),
    send: async (_, space, job, text, opts) => {
      sent.push({ space, job, text, opts });
      return "turn";
    },
  },
});
async function until(test) {
  const end = Date.now() + 60000;
  while (!test()) {
    assert.equal(errors.length, 0, errors.join(", "));
    assert.ok(Date.now() < end, "Voice response timed out");
    await wait(20);
  }
}
let session;
try {
  session = await service.start(
    {
      principal: { caller: "session", personId, spaces: "all", origin: "local" },
      personId,
      spaceId,
      jobId,
      director: true,
      mode: "agent",
      engine: "local",
    },
    {
      state: (value) => {
        state = value;
      },
      audio: (pcm, rate) => {
        assert.equal(rate, 24000);
        audio.push(...pcm);
      },
      transcript() {},
      flush() {},
      ended() {},
      error: (code, text) => errors.push(`${code} ${text}`),
    },
  );
  let seq = 0;
  const event = (turnId, kind, data) =>
    hub.publish(`job:${jobId}`, { turnId, jobId, spaceId, seq: ++seq, kind, data });
  const reply = (id, text) => {
    event(id, "system.note", { kind: "voice.spoken" });
    event(id, "message.assistant", { messageId: id, text });
    event(id, "turn.ended", {});
  };
  reply("turn_one", "Two jobs are still running.");
  await until(() => audio.length && state === "listening");
  // Simulate the 16 kHz microphone with a synthetic 24 kHz reply and one second of quiet.
  const samples = new Int16Array(Math.floor((audio.length * 2) / 3) + 16000);
  for (let i = 0; i < samples.length - 16000; i++) samples[i] = audio[Math.floor(i * 1.5)];
  audio.length = 0;
  const view = { spaceId: "spc_build", jobId: "job_build" };
  session.control({ type: "view", view });
  for (let i = 0; i < samples.length; i += 320) session.pushAudio(samples.subarray(i, i + 320));
  session.control({ type: "view", view: null });
  await until(() => sent.length && state === "thinking");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].job, jobId);
  assert.equal(sent[0].space, spaceId);
  assert.equal(sent[0].opts.spoken, true);
  assert.deepEqual(sent[0].opts.voiceView, view);
  assert.match(sent[0].text, /jobs are still running/i);
  event("turn_two", "system.note", { kind: "voice.spoken" });
  event("turn_two", "message.delta", { messageId: "stream", text: "The build is still running." });
  const start = performance.now();
  await until(() => audio.length > 0);
  console.log("First PCM before final text (ms)", Math.round(performance.now() - start));
  assert.equal(state, "speaking");
  event("turn_two", "message.delta", { messageId: "stream", text: " Two jobs" });
  event("turn_two", "message.assistant", {
    messageId: "stream",
    text: "The build is still running. Two jobs remain.",
  });
  event("turn_two", "turn.ended", {});
  await until(() => audio.length && state === "listening");
  console.log("Passed local speech loopback with simulated Director:", sent[0].text);
} finally {
  await session?.stop();
  local.shutdown();
}
